import * as fs from "node:fs";
import { pathToFileURL } from "node:url";
import * as path from "pathe";
import { loadConfigPath } from "#/cli/config/config-path";
import { getErrorDiagnostics, withErrorDiagnostics } from "#/cli/errors/error-diagnostics";
import { CLIError } from "#/cli/errors/errors";
import {
  atUserModule,
  configInvalidError,
  configIssuesError,
  syntaxInvalidError,
} from "#/cli/errors/validation-errors";
import { flattenZodIssues, type FlatIssue } from "#/cli/errors/zod-issues";
import {
  envOverrideEntries,
  mapEnvOverrides,
  parseConfigExport,
  type WorkspaceExport,
} from "#/parser/app-config/config-export";
import { PluginConfigSchema } from "#/parser/plugin-config/index";
import { isPluginValidationError } from "#/utils/plugin-validation-error";
import { assertEnvHasNoSecrets, resolveEnvValue } from "./env-secret-scan";
import { installCliTailordbStub } from "./mock";
import { currentImportNonce, IMPORT_NONCE_PARAM } from "./user-modules";
import type { CLIErrorCode } from "#/cli/errors/codes";
import type { AssertUniqueLocalTailorDBTypeNamesArgs } from "#/cli/services/tailordb/type-name-validation";
import type { AppConfig, EnvEntry, EnvValue } from "#/configure/config/types";
import type { WorkspaceRepresentation } from "#/parser/app-config/types";
import type { Plugin } from "#/plugin/types";

/**
 * App config whose `env` entries have been resolved to the values that get
 * deployed: the `{ value, allowSecretReason }` form accepted in `defineConfig`
 * is unwrapped during loading, so nothing downstream can deploy a wrapper
 * object or the reason string alongside the value.
 */
export type ResolvedEnvAppConfig = Omit<AppConfig, "env"> & {
  env?: Record<string, EnvValue> | undefined;
};

/** Loaded configuration with resolved path. */
export type LoadedConfig = ResolvedEnvAppConfig & { path: string };

/**
 * A `defineWorkspace()` or `defineApp()` config with its `env` values resolved, and its path.
 *
 * **Beta:** This API may change in future releases.
 */
export type LoadedWorkspaceConfig = WorkspaceRepresentation<EnvValue> &
  Pick<WorkspaceExport, "definedBy"> & { path: string };

/**
 * Whether a loaded config is a `defineWorkspace()` or `defineApp()` config.
 * @param config - Loaded config of either kind
 * @returns `true` for a workspace config
 */
export function isLoadedWorkspaceConfig(
  config: LoadedConfig | LoadedWorkspaceConfig,
): config is LoadedWorkspaceConfig {
  return "apps" in config;
}

/**
 * Decide which TailorDB namespaces of a config must not share a type name.
 * @param config - Loaded config of either kind
 * @returns The namespaces each application of a workspace config lists, or undefined for a
 * `defineConfig()` config, whose namespaces all belong to its one application
 */
export function tailorDBTypeNameGroupsOf(
  config: LoadedConfig | LoadedWorkspaceConfig,
): AssertUniqueLocalTailorDBTypeNamesArgs["groups"] {
  if (!isLoadedWorkspaceConfig(config)) return undefined;
  return Object.entries(config.apps).map(([application, app]) => ({
    application,
    namespaces: app.db,
  }));
}

/**
 * A loaded config file, told apart by the function that defined its default export.
 *
 * **Beta:** This API may change in future releases.
 */
export type LoadedConfigFile =
  | { kind: "config"; config: LoadedConfig; plugins: Plugin[] }
  | { kind: "workspace"; workspace: LoadedWorkspaceConfig; plugins: Plugin[] };

const CONFIG_NOT_FOUND_SUGGESTION =
  "Run from the app directory, or pass the config file with `configPath` / `--config`.";

export interface LoadConfigOptions {
  /** Import cache-busting value for callers that reload the config module after a rebuild. */
  importNonce?: string | undefined;
}

/** The config and plugins {@link loadConfig} loads. */
export interface LoadConfigResult {
  config: LoadedConfig;
  plugins: Plugin[];
}

/** What a command that does not accept a workspace config says about it. */
export interface ConfigKindUnsupportedOptions {
  message: string;
  suggestion?: string;
}

/**
 * The error a command throws for a `defineWorkspace()` or `defineApp()` config it does not accept.
 * @param workspace - The loaded workspace config
 * @param options - What the command says about the config
 * @returns The error, located at the config file
 */
export function configKindUnsupportedError(
  workspace: LoadedWorkspaceConfig,
  options: ConfigKindUnsupportedOptions,
): unknown {
  return atUserModule(CLIError({ code: "CONFIG_KIND_UNSUPPORTED", ...options }), workspace.path);
}

/**
 * Load Tailor configuration file and associated plugins. A config defined with `defineWorkspace()`
 * or `defineApp()` is rejected with `CONFIG_KIND_UNSUPPORTED`; `loadConfigFile()` loads every kind.
 * @param configPath - Optional explicit config path
 * @param options - Optional module import behavior.
 * @returns Loaded config, plugins, and config path
 */
export async function loadConfig(
  configPath?: string,
  options: LoadConfigOptions = {},
): Promise<LoadConfigResult> {
  const loaded = await loadConfigFile(configPath, options);
  if (loaded.kind === "workspace") {
    throw configKindUnsupportedError(loaded.workspace, {
      message:
        "This command does not support a config defined with defineWorkspace() or defineApp() yet.",
    });
  }
  return { config: loaded.config, plugins: loaded.plugins };
}

function resolveEnv(env: Record<string, EnvEntry>): Record<string, EnvValue> {
  return Object.fromEntries(
    Object.entries(env).map(([key, entry]) => [key, resolveEnvValue(entry)]),
  );
}

/**
 * Load a Tailor configuration file of any kind and its plugins.
 *
 * **Beta:** This API may change in future releases.
 * @param configPath - Optional explicit config path
 * @param options - Optional module import behavior.
 * @returns The `defineConfig()` config, or the workspace a `defineWorkspace()` or `defineApp()` config describes, with its plugins
 */
export async function loadConfigFile(
  configPath?: string,
  options: LoadConfigOptions = {},
): Promise<LoadedConfigFile> {
  installCliTailordbStub();
  const foundPath = loadConfigPath(configPath);
  if (!foundPath) {
    throw CLIError({
      code: "CONFIG_NOT_FOUND",
      message:
        "Configuration file not found: tailor.config.ts not found in current or parent directories",
      suggestion: CONFIG_NOT_FOUND_SUGGESTION,
    });
  }
  const resolvedPath = path.resolve(process.cwd(), foundPath);

  if (!fs.existsSync(resolvedPath)) {
    throw CLIError({
      code: "CONFIG_NOT_FOUND",
      message: `Configuration file not found: ${foundPath}`,
      suggestion: "Check the path given with `configPath` / `--config` or TAILOR_CONFIG_PATH.",
      context: { file: resolvedPath },
    });
  }

  const configUrl = pathToFileURL(resolvedPath);
  const importNonce = options.importNonce ?? currentImportNonce();
  if (importNonce) {
    configUrl.searchParams.set(IMPORT_NONCE_PARAM, importNonce);
  }
  let configModule: unknown;
  try {
    configModule = await import(configUrl.href);
  } catch (error) {
    throw atConfigSource(error, resolvedPath);
  }
  if (
    typeof configModule !== "object" ||
    configModule === null ||
    !("default" in configModule) ||
    !configModule.default
  ) {
    throw configIssuesError({
      file: resolvedPath,
      exportName: "default",
      subject: "Tailor config",
      issues: [{ path: [], message: "default export not found" }],
      suggestion:
        "Export the config as the default export: export default defineConfig({ ... }), or defineWorkspace() or defineApp() in place of defineConfig()",
    });
  }

  const parsed = parseConfigExport(configModule.default);
  if (!parsed.success) {
    throw configInvalidError({
      file: resolvedPath,
      exportName: "default",
      subject: "Tailor config",
      error: parsed.error,
    });
  }

  if (parsed.data.kind === "config") {
    await assertEnvHasNoSecrets({ env: parsed.data.config.env, configPath: resolvedPath });
  } else {
    await assertEnvHasNoSecrets({
      env: parsed.data.workspace.env,
      overrides: envOverrideEntries(parsed.data),
      configPath: resolvedPath,
    });
  }

  const allPlugins: Plugin[] = [];
  if (Object.hasOwn(configModule, "plugins")) {
    const pluginsExport = (configModule as Record<string, unknown>).plugins;
    const pluginsTarget = {
      file: resolvedPath,
      exportName: "plugins",
      subject: "`plugins` export",
    } as const;
    if (!Array.isArray(pluginsExport)) {
      throw configIssuesError({
        ...pluginsTarget,
        issues: [
          {
            path: [],
            message: `expected an array returned by definePlugins(), got ${pluginsExport === null ? "null" : typeof pluginsExport}`,
          },
        ],
      });
    }
    const issues: FlatIssue[] = [];
    const seenIds = new Set<string>();
    let hasDuplicateId = false;
    for (const [index, item] of pluginsExport.entries()) {
      const result = PluginConfigSchema.safeParse(item);
      if (!result.success) {
        issues.push(...flattenZodIssues(result.error.issues, [index]));
        continue;
      }
      if (seenIds.has(result.data.id)) {
        issues.push({ path: [index, "id"], message: `Duplicate plugin ID "${result.data.id}"` });
        hasDuplicateId = true;
        continue;
      }
      seenIds.add(result.data.id);
      // Not result.data: parsing copies into a plain object, dropping a class plugin's methods and private state.
      allPlugins.push(item as Plugin);
    }
    if (issues.length > 0) {
      throw configIssuesError({
        ...pluginsTarget,
        issues,
        suggestion: hasDuplicateId ? "Give each plugin a unique ID." : undefined,
      });
    }
  }

  if (parsed.data.kind === "config") {
    const appConfig: AppConfig = parsed.data.config;
    return {
      kind: "config",
      config: {
        ...appConfig,
        ...(appConfig.env ? { env: resolveEnv(appConfig.env) } : {}),
        path: resolvedPath,
      } as LoadedConfig,
      plugins: allPlugins,
    };
  }
  return {
    kind: "workspace",
    workspace: toLoadedWorkspaceConfig(parsed.data, resolvedPath),
    plugins: allPlugins,
  };
}

/**
 * Resolve the `env` values of a parsed workspace and attach the path of its config file.
 * @param parsed - Workspace parsed from a `defineWorkspace()` or `defineApp()` config
 * @param configPath - Absolute path of the config file
 * @returns The loaded workspace
 */
export function toLoadedWorkspaceConfig(
  parsed: WorkspaceExport,
  configPath: string,
): LoadedWorkspaceConfig {
  const { workspace, definedBy } = parsed;
  return {
    ...workspace,
    env: resolveEnv(workspace.env),
    envOverrides: mapEnvOverrides(workspace.envOverrides, resolveEnv),
    definedBy,
    path: configPath,
  };
}

/**
 * Carry a plugin's own validation code, which `cliErrorCodes` cannot list, as the CLI error code.
 * @param code - Code the plugin's `PluginValidationError` reports
 * @returns The plugin's code, or `CLI_ERROR` when it is empty
 */
function pluginReportedCode(code: string): CLIErrorCode {
  return (code || "CLI_ERROR") as CLIErrorCode;
}

/**
 * Point a failure raised while importing the config at the source it came from.
 *
 * Unparsable source names the file it was found in, which is the imported
 * module rather than the config when the config imports it. Anything else is
 * attributed to the config file, the one location loading it establishes, and
 * a failure that already carries a source location keeps it.
 * @param error - Value thrown while importing the config
 * @param resolvedPath - Absolute path to the config file
 * @returns An Error carrying the source location the failure points at
 */
export function atConfigSource(error: unknown, resolvedPath: string): unknown {
  if (isPluginValidationError(error)) {
    return atUserModule(
      withErrorDiagnostics(
        CLIError({
          code: pluginReportedCode(error.code),
          message: error.message,
          suggestion: error.suggestion,
          context: error.context,
          cause: error,
        }),
        getErrorDiagnostics(error),
      ),
      resolvedPath,
    );
  }
  return syntaxInvalidError(error) ?? atUserModule(error, resolvedPath);
}
