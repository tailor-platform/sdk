import * as fs from "node:fs";
import * as path from "pathe";
import { getDistDir } from "#/cli/bundler/dist-dir";
import {
  isLoadedWorkspaceConfig,
  loadConfigFile,
  tailorDBTypeNameGroupsOf,
  type LoadedConfig,
  type LoadedWorkspaceConfig,
} from "#/cli/config/config-loader";
import { errorToJson } from "#/cli/errors/error-json";
import { CLIError, isCLIError } from "#/cli/errors/errors";
import { type CLIWarning, withCollectedWarnings } from "#/cli/errors/warnings";
import {
  generateUserTypes,
  generateWorkspaceUserTypes,
  type GenerateUserTypesResult,
} from "#/cli/generate/type-generator";
import { defineUnambiguousContextField } from "#/cli/generate/unambiguous-context-field";
import {
  defineApplication,
  definePluginResolverServices,
  defineWorkspaceServices,
  generatePluginFilesIfNeeded,
  type ConfigServices,
} from "#/cli/services/application";
import { getAuthInput } from "#/cli/services/auth/auth-input";
import { createExecutorService } from "#/cli/services/executor/service";
import { assertUniqueLocalTailorDBTypeNames } from "#/cli/services/tailordb/type-name-validation";
import { withSpan } from "#/cli/telemetry/index";
import { logger, plainRedacted, styles } from "#/cli/ui/logger";
import { guardProgressListener } from "#/cli/ui/progress-listener";
import { PluginManager } from "#/plugin/manager";
import { assertDefined } from "#/utils/assert";
import type { GENERATION_TIME_HOOK_KEYS } from "#/parser/plugin-config/hooks";
import type { TypeSourceInfo, TailorDBType } from "#/parser/service/tailordb/types";
import type {
  GeneratorResult,
  TailorDBNamespaceData,
  ResolverNamespaceData,
  Plugin,
  PluginAttachment,
} from "#/plugin/types";
import type { Executor } from "#/types/executor.generated";
import type { Resolver } from "#/types/resolver.generated";
import type { GeneratedPluginFile, GenerateOptions, GenerateProgressEvent } from "./options";

type TypeInfo = {
  types: Record<string, TailorDBType>;
  sourceInfo: TypeSourceInfo;
  pluginAttachments: ReadonlyMap<string, readonly PluginAttachment[]>;
};

/** What `generate()` generated. */
export interface GenerateResult {
  /** The user type definitions, as `generateUserTypes()` reports them */
  typeDefinitions: GenerateUserTypesResult;
  /**
   * The files plugins' generation hooks returned: by phase (TailorDB, resolvers, executors),
   * then in plugin order, then in the order each hook returned them.
   */
  files: GeneratedPluginFile[];
  /** What the generation warned about, in the order it warned; left out when there is nothing */
  warnings?: CLIWarning[];
}

/**
 * Generation manager type.
 */
export type GenerationManager = {
  readonly configServices: ConfigServices;
  readonly baseDir: string;
  readonly services: {
    tailordb: Record<string, TypeInfo>;
    resolver: Record<string, Record<string, Resolver>>;
    executor: Record<string, Executor>;
  };
  generate: () => Promise<GeneratedPluginFile[]>;
};

function generationStarted(
  config: LoadedConfig | LoadedWorkspaceConfig,
): Extract<GenerateProgressEvent, { type: "generationStarted" }> {
  const event = { type: "generationStarted", configPath: config.path } as const;
  if (!isLoadedWorkspaceConfig(config)) return { ...event, application: config.name };
  const [appName] = Object.keys(config.apps);
  return config.definedBy === "defineApp" && appName !== undefined
    ? { ...event, application: appName }
    : event;
}

/**
 * Parameters for creating a generation manager
 */
export interface CreateGenerationManagerParams {
  /** Services the config defines */
  configServices: ConfigServices;
  /** The `defineConfig()` or workspace config the services come from */
  config: LoadedConfig | LoadedWorkspaceConfig;
  /** Plugin manager for processing plugins */
  pluginManager?: PluginManager | undefined;
  /** Receives what the generation does while it runs */
  onProgress?: GenerateOptions["onProgress"];
}

/**
 * Creates a generation manager.
 * @param params - Parameters for creating the generation manager
 * @returns GenerationManager instance
 */
export function createGenerationManager(params: CreateGenerationManagerParams): GenerationManager {
  const { configServices, config, pluginManager } = params;
  const onProgress = guardProgressListener(params.onProgress);
  const configPath = config.path;
  const configDir = path.dirname(configPath);
  const baseDir = path.resolve(getDistDir(), "generated");
  fs.mkdirSync(baseDir, { recursive: true });

  const services: {
    tailordb: Record<string, TypeInfo>;
    resolver: Record<string, Record<string, Resolver>>;
    executor: Record<string, Executor>;
  } = { tailordb: {}, resolver: {}, executor: {} };

  // Get plugins that have generation hooks
  const generationPlugins = pluginManager?.getPluginsWithGenerationHooks() ?? [];

  // =========================================================================
  // Plugin phase-complete hook runner
  // =========================================================================

  /**
   * Build TailorDB namespace data array from loaded services.
   * @returns Array of TailorDB namespace data
   */
  function buildTailorDBData(): TailorDBNamespaceData[] {
    return Object.entries(services.tailordb).map(([namespace, info]) => ({
      namespace,
      tables: info.types,
      sourceInfo: new Map(Object.entries(info.sourceInfo)),
      pluginAttachments: info.pluginAttachments,
    }));
  }

  /**
   * Build resolver namespace data array from loaded services.
   * @returns Array of resolver namespace data
   */
  function buildResolverData(): ResolverNamespaceData[] {
    return Object.entries(services.resolver).map(([namespace, resolvers]) => ({
      namespace,
      resolvers,
    }));
  }

  /**
   * Run a plugin's phase-complete hook and write any generated files.
   * @param plugin - Plugin to run the hook on
   * @param hookName - Name of the hook to call
   * @returns The files the hook returned
   */
  async function runPluginPhaseHook(
    plugin: Plugin,
    hookName: (typeof GENERATION_TIME_HOOK_KEYS)[number],
  ): Promise<GeneratedPluginFile[]> {
    const hook = plugin[hookName];
    if (!hook) return [];

    const pluginBaseDir = path.join(baseDir, plugin.id);
    const auths = Object.fromEntries(
      configServices.authServices.map((authService) => [
        authService.config.name,
        getAuthInput(authService),
      ]),
    );
    const withAuthField = <Context extends object>(context: Context) =>
      defineUnambiguousContextField(context, {
        key: "auth",
        candidates: auths,
        candidatesLabel: "Auth services",
        replacement: "auths",
      });
    const tailordb = buildTailorDBData();

    let result: GeneratorResult;

    switch (hookName) {
      case "onTailorDBReady":
        result = await assertDefined(
          plugin.onTailorDBReady,
          "plugin.onTailorDBReady hook missing",
        )(
          withAuthField({
            tailordb,
            auths,
            baseDir: pluginBaseDir,
            configPath,
            pluginConfig: plugin.pluginConfig,
          }),
        );
        break;
      case "onResolverReady":
        result = await assertDefined(
          plugin.onResolverReady,
          "plugin.onResolverReady hook missing",
        )(
          withAuthField({
            tailordb,
            resolvers: buildResolverData(),
            auths,
            baseDir: pluginBaseDir,
            configPath,
            pluginConfig: plugin.pluginConfig,
          }),
        );
        break;
      case "onExecutorReady":
        result = await assertDefined(
          plugin.onExecutorReady,
          "plugin.onExecutorReady hook missing",
        )(
          withAuthField({
            tailordb,
            resolvers: buildResolverData(),
            executors: { ...services.executor },
            auths,
            baseDir: pluginBaseDir,
            configPath,
            pluginConfig: plugin.pluginConfig,
          }),
        );
        break;
    }

    return writeGeneratedFiles(plugin.id, result);
  }

  /**
   * Run a specific generation-time hook for all plugins that implement it.
   * Each hook runs at its natural pipeline phase, ensuring outputs from earlier
   * phases are available when later phases load resolvers/executors.
   * @param hookName - Name of the hook to call
   * @returns The files the hooks returned, in plugin order
   */
  async function runPluginHook(
    hookName: (typeof GENERATION_TIME_HOOK_KEYS)[number],
  ): Promise<GeneratedPluginFile[]> {
    const plugins = generationPlugins.filter((p) => p[hookName] != null);
    if (plugins.length === 0) return [];
    const results = await Promise.allSettled(
      plugins.map(async (plugin) => {
        try {
          return await runPluginPhaseHook(plugin, hookName);
        } catch (error) {
          logger.error(`Error processing plugin ${styles.bold(plugin.id)} (${hookName})`);
          logger.error(String(error));
          throw error;
        }
      }),
    );
    const failures = results.flatMap((result, index) =>
      result.status === "rejected"
        ? [
            {
              plugin: assertDefined(plugins[index], "Plugin result has no matching plugin").id,
              reason: result.reason as unknown,
            },
          ]
        : [],
    );
    if (failures.length > 0) {
      throw CLIError({
        code: "PLUGIN_GENERATION_FAILED",
        message: `Plugin generation failed during ${hookName}.`,
        details: failures
          .map(
            ({ plugin, reason }) =>
              `${plugin}: ${isCLIError(reason) ? plainRedacted(reason.format()) : String(reason)}`,
          )
          .join("\n"),
        context: {
          hook: hookName,
          failures: failures.map(({ plugin, reason }) => ({
            plugin,
            error: errorToJson(reason, { includeStack: logger.verbose }).error,
          })),
        },
      });
    }
    return results.flatMap((result) => (result.status === "fulfilled" ? result.value : []));
  }

  // =========================================================================
  // Shared file writing
  // =========================================================================

  /**
   * Write generated files to disk.
   * @param sourceId - Plugin ID for logging
   * @param result - Generation result containing files to write
   * @returns The files, in the order the result lists them
   */
  async function writeGeneratedFiles(
    sourceId: string,
    result: GeneratorResult,
  ): Promise<GeneratedPluginFile[]> {
    const files = await Promise.all(
      result.files.map(async (file) => {
        const filePath = path.resolve(configDir, file.path);
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        return new Promise<GeneratedPluginFile>((resolve, reject) => {
          const relativePath = path.relative(process.cwd(), filePath);
          if (file.skipIfExists && fs.existsSync(filePath)) {
            logger.debug(`${sourceId} | skip existing: ${relativePath}`);
            return resolve({ plugin: sourceId, path: filePath, written: false });
          }

          fs.writeFile(filePath, file.content, (err) => {
            if (err) {
              logger.error(`Error writing file ${styles.bold(relativePath)}`);
              reject(err);
            } else {
              logger.debug(`${sourceId} | generate: ${styles.success(relativePath)}`);
              resolve({ plugin: sourceId, path: filePath, written: true });
            }
          });
        });
      }),
    );
    if (files.length > 0) {
      onProgress({ type: "pluginFilesWritten", plugin: sourceId, files });
    }
    return files;
  }

  return {
    configServices,
    baseDir,
    services,

    async generate(): Promise<GeneratedPluginFile[]> {
      const files: GeneratedPluginFile[] = [];
      onProgress(generationStarted(config));

      // Load TailorDB tables (includes plugin-generated tables)
      await withSpan("generate.loadTailorDBTypes", async (span) => {
        span.setAttribute("generate.namespace_count", configServices.tailorDBServices.length);
        for (const db of configServices.tailorDBServices) {
          const namespace = db.namespace;
          await withSpan(`generate.loadTypes.${namespace}`, async () => {
            try {
              await db.loadTypes();

              // Process namespace plugins after loading tables
              // These plugins generate tables without requiring a source table
              await db.processNamespacePlugins();

              services.tailordb[namespace] = {
                types: db.types,
                sourceInfo: db.typeSourceInfo,
                pluginAttachments: db.pluginAttachments,
              };
            } catch (error) {
              logger.error(`Error loading tables for TailorDB service ${styles.bold(namespace)}`);
              throw error;
            }
          });
        }
        try {
          assertUniqueLocalTailorDBTypeNames({
            tailorDBServices: configServices.tailorDBServices,
            groups: tailorDBTypeNameGroupsOf(config),
          });
        } catch (error) {
          logger.error("Error validating TailorDB table names");
          throw error;
        }
      });
      const resolverServices = [
        ...configServices.resolverServices,
        ...definePluginResolverServices(config, pluginManager),
      ];

      // Generate plugin type and executor files
      // This must happen after TailorDB tables are loaded since plugins process during table loading
      const { pluginExecutorFiles, executorService } = await withSpan(
        "generate.pluginFiles",
        async () => {
          const pluginExecutorFiles = generatePluginFilesIfNeeded(
            pluginManager,
            configServices.tailorDBServices,
            configPath,
          );
          const executorService =
            configServices.executorService ??
            (pluginExecutorFiles.length > 0
              ? createExecutorService({ config: { files: [] }, baseDir: configDir })
              : undefined);
          return { pluginExecutorFiles, executorService };
        },
      );

      // Resolve Auth namespaces (depends on TailorDB)
      if (configServices.authServices.length > 0) {
        await withSpan("generate.resolveAuthNamespaces", async () => {
          for (const authService of configServices.authServices) {
            await authService.resolveNamespaces();
          }
        });
      }

      // Run plugin hooks for onTailorDBReady
      const hasOnTailorDBReady = generationPlugins.some((p) => p.onTailorDBReady != null);
      if (hasOnTailorDBReady) {
        files.push(
          ...(await withSpan("generate.onTailorDBReady", async () =>
            runPluginHook("onTailorDBReady"),
          )),
        );
      }

      // Load Resolvers (can now import generated files)
      await withSpan("generate.loadResolvers", async () => {
        for (const resolverService of resolverServices) {
          const namespace = resolverService.namespace;
          await withSpan(`generate.loadResolvers.${namespace}`, async () => {
            try {
              await resolverService.loadResolvers();
              const namespaceResolvers: Record<string, Resolver> = {};
              services.resolver[namespace] = namespaceResolvers;
              Object.entries(resolverService.resolvers).forEach(([_, resolver]) => {
                namespaceResolvers[resolver.name] = resolver;
              });
            } catch (error) {
              logger.error(
                `Error loading resolvers for Resolver service ${styles.bold(namespace)}`,
              );
              throw error;
            }
          });
        }
      });

      // Run plugin hooks for onResolverReady
      const hasOnResolverReady = generationPlugins.some((p) => p.onResolverReady != null);
      if (hasOnResolverReady) {
        files.push(
          ...(await withSpan("generate.onResolversReady", async () =>
            runPluginHook("onResolverReady"),
          )),
        );
      }

      // Load Executors (can now import generated files)
      await withSpan("generate.loadExecutors", async () => {
        if (executorService) {
          await executorService.loadExecutors();
          // Load plugin-generated executors from generated TypeScript files
          if (pluginExecutorFiles.length > 0) {
            await executorService.loadPluginExecutorFiles([...pluginExecutorFiles]);
          }
        }
        // Get all executors (file-based and plugin-generated)
        const allExecutors = executorService?.executors ?? {};
        Object.entries(allExecutors).forEach(([key, executor]) => {
          services.executor[key] = executor;
        });
      });

      // Run plugin hooks for onExecutorReady
      const hasOnExecutorReady = generationPlugins.some((p) => p.onExecutorReady != null);
      if (hasOnExecutorReady) {
        files.push(
          ...(await withSpan("generate.onExecutorsReady", async () =>
            runPluginHook("onExecutorReady"),
          )),
        );
      }
      return files;
    },
  };
}

/**
 * Run code generation using the Tailor configuration.
 * @param options - Generation options
 * @returns The type definitions and the files plugins generated
 */
export async function generate(options?: GenerateOptions): Promise<GenerateResult> {
  return withCollectedWarnings(() =>
    withSpan("generate", async (rootSpan) => {
      const loaded = await withSpan("generate.loadConfig", async () => {
        return loadConfigFile(options?.configPath);
      });
      const pluginManager =
        loaded.plugins.length > 0 ? new PluginManager(loaded.plugins) : undefined;

      const onProgress = guardProgressListener(options?.onProgress);

      if (loaded.kind === "workspace") {
        const { workspace } = loaded;
        const typeDefinitions = await withSpan("generate.generateUserTypes", async () =>
          generateWorkspaceUserTypes({ workspace }),
        );
        onProgress({ type: "typeDefinitionsGenerated", typeDefinitions });
        const configServices = defineWorkspaceServices({ workspace, pluginManager });
        const files = await createGenerationManager({
          configServices,
          config: workspace,
          pluginManager,
          onProgress,
        }).generate();
        return { typeDefinitions, files };
      }

      const { config } = loaded;
      const typeDefinitions = await withSpan("generate.generateUserTypes", async () =>
        generateUserTypes({ config, configPath: config.path }),
      );
      onProgress({ type: "typeDefinitionsGenerated", typeDefinitions });

      // Create a lightweight application (tables not yet loaded)
      const application = defineApplication({ config, pluginManager });

      rootSpan.setAttribute("app.name", application.config.name);

      const manager = createGenerationManager({
        configServices: application,
        config,
        pluginManager,
        onProgress,
      });
      const files = await manager.generate();
      return { typeDefinitions, files };
    }),
  );
}
