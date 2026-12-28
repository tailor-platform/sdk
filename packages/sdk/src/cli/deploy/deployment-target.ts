import * as fs from "node:fs";
import * as path from "pathe";
import { readDeployConfigPathEnv } from "#/cli/args/args";
import { createProjectCacheManager } from "#/cli/cache/manager";
import {
  loadConfigFile,
  type LoadedConfig,
  type LoadedConfigFile,
  type LoadedWorkspaceConfig,
} from "#/cli/config/config-loader";
import { loadConfigPath } from "#/cli/config/config-path";
import { beginUserModuleRun } from "#/cli/config/user-modules";
import { CLIError, internalError } from "#/cli/errors/errors";
import { generateUserTypes, generateWorkspaceUserTypes } from "#/cli/generate/type-generator";
import { type OperatorClient } from "#/cli/platform/client";
import {
  loadApplication,
  loadWorkspace,
  NO_ENV_OVERRIDES,
  type Application,
  type LoadWorkspaceResult,
  type ConfigServices,
  type EnvOverrides,
  type ServiceSettings,
} from "#/cli/services/application";
import { withSpan } from "#/cli/telemetry/index";
import { PluginManager } from "#/plugin/manager";
import { assertDefined } from "#/utils/assert";
import { beginWaitPointScope } from "#/utils/wait-point-registry";
import {
  type AppIdLock,
  type AppIdMoveConfirmation,
  appIdPlanModeForDeploy,
  findAppIdLock,
  resolveLockedAppIds,
} from "./app-id-lock";
import { ensureConfigIdForDeploy, warnMissingAppId } from "./config-id-injector";
import { deployApplicationOf, workspaceDeployApplications } from "./deploy-application";
import { applicationOwner } from "./label";
import { reportDeployProgress } from "./progress";
import type { Plugin } from "#/plugin/types";
import type { DeployApplication } from "./deploy-application";
import type { DeployOwner } from "./label";

type LoadedDeployConfig = LoadedConfigFile;

type LoadDeployConfigParams = {
  configPath: string | undefined;
  dryRun: boolean;
  buildOnly: boolean;
};

/** Runs `evaluate`, which imports the configs at `configPaths`, under conditions of its own. */
export type EvaluateDeployConfigs = (
  configPaths: readonly string[],
  evaluate: () => Promise<LoadedDeployConfig[]>,
) => Promise<LoadedDeployConfig[]>;

type LoadDeployConfigsParams = Omit<LoadDeployConfigParams, "configPath"> & {
  configPaths: ReadonlyArray<string | undefined>;
  /** Asks whether a config with no recorded app id is a moved one; without it, that stops. */
  confirmAppIdMove?: AppIdMoveConfirmation | undefined;
  evaluateConfigs?: EvaluateDeployConfigs | undefined;
  /** An earlier load of the same configs, whose app ids this load keeps. */
  appIdsFrom?: ReadonlyArray<LoadedDeployConfig> | undefined;
};

type BuildDeploymentTargetParams = {
  configPath: string | undefined;
  loadedConfig?: LoadedDeployConfig | undefined;
  dryRun: boolean;
  buildOnly: boolean;
  noCache: boolean;
  cacheDir: string;
  /** Operator client used to resolve `env` static website placeholders while bundling. Omitted in `--build-only`. */
  client?: OperatorClient | undefined;
  /** Workspace ID paired with `client`. */
  workspaceId?: string | undefined;
  /** Static website names planned by any config in the same deploy run. */
  expectedLocalStaticWebsiteNames?: ReadonlySet<string> | undefined;
  /**
   * This same config's own prior build. When present, only `env` resolution
   * and the bundles it feeds are redone; everything else (config parsing,
   * TailorDB loading, plugin execution, and the HTTP-adapter bundles) is
   * reused as-is.
   */
  previous?: BuiltDeploymentTarget | undefined;
};

/** The config file a deployment target builds. */
export type DeploymentSource =
  | { kind: "config"; config: LoadedConfig; application: Application }
  | { kind: "workspace"; workspace: LoadedWorkspaceConfig };

/**
 * Name of the application a `defineConfig()` config deploys, which messages and per-config `--json`
 * fields show.
 * @param source - The config file a target builds
 * @returns The application name, or undefined for a workspace config
 */
export function sourceApplicationName(source: DeploymentSource): string | undefined {
  return source.kind === "config" ? source.application.name : undefined;
}

/**
 * Path of the config file a target builds, which keys per-config state within a deploy run.
 * @param source - The config file a target builds
 * @returns The config file path
 */
export function sourcePath(source: DeploymentSource): string {
  return source.kind === "config" ? source.config.path : source.workspace.path;
}

/**
 * Settings a loaded config file's services share.
 * @param entry - A loaded config file of either kind
 * @returns Its settings
 */
export function loadedSettings(entry: LoadedConfigFile): ServiceSettings {
  return entry.kind === "config" ? entry.config : entry.workspace;
}

export type BuiltDeploymentTarget = {
  plugins: readonly Plugin[];
  /** The config file this target builds, with the application a `defineConfig()` config deploys. */
  source: DeploymentSource;
  /** Settings the config's services share. */
  config: ServiceSettings;
  /** The services the config defines. */
  application: ConfigServices;
  /** `env` values each service uses in place of the root values with the same keys. */
  envOverrides: EnvOverrides;
  /** Owner of the resources the config deploys. */
  owner: DeployOwner;
  /** Applications the config deploys. */
  applications: ReadonlyArray<DeployApplication>;
  workflowBuildResult: Awaited<ReturnType<typeof loadApplication>>["workflowBuildResult"];
  httpAdapterBuildResult: Awaited<ReturnType<typeof loadApplication>>["httpAdapterBuildResult"];
  bundledScripts: Awaited<ReturnType<typeof loadApplication>>["bundledScripts"];
  reusableBuildState: Awaited<ReturnType<typeof loadApplication>>["reusableBuildState"];
};

type BuildDeploymentTargetsParams = Omit<
  BuildDeploymentTargetParams,
  "configPath" | "loadedConfig" | "previous"
> & {
  configPaths: ReadonlyArray<string | undefined>;
  loadedConfigs?: ReadonlyArray<LoadedDeployConfig> | undefined;
  buildTarget?:
    | ((params: BuildDeploymentTargetParams) => Promise<BuiltDeploymentTarget>)
    | undefined;
  /** Prior builds, matched to `configPaths` by index (same array, same order). */
  previousTargets?: ReadonlyArray<BuiltDeploymentTarget> | undefined;
};
/**
 * Parse the deploy config option into one or more config paths.
 * @param configPath - The `configPath` option: one path, comma-separated paths, or an array of paths
 * @returns Config paths, or one undefined entry to preserve default config lookup
 */
export function parseDeployConfigPaths(
  configPath?: string | readonly string[],
): Array<string | undefined> {
  const rawConfigPath = configPath ?? readDeployConfigPathEnv();
  if (rawConfigPath === undefined) {
    return [undefined];
  }

  const configPaths = (
    typeof rawConfigPath === "string" ? rawConfigPath.split(",") : rawConfigPath
  ).map((entry) => entry.trim());
  if (configPaths.length === 0 || configPaths.some((entry) => entry.length === 0)) {
    throw CLIError({
      code: "DEPLOY_CONFIG_REQUIRED",
      message: "`configPath` / `--config` must contain one or more non-empty config paths.",
      command: "deploy",
    });
  }
  return configPaths;
}
async function buildDeploymentTarget(
  params: BuildDeploymentTargetParams,
): Promise<BuiltDeploymentTarget> {
  const {
    configPath,
    loadedConfig,
    dryRun,
    buildOnly,
    noCache,
    cacheDir,
    client,
    workspaceId,
    expectedLocalStaticWebsiteNames,
    previous,
  } = params;
  const loaded =
    loadedConfig ??
    assertDefined(
      (await loadDeployConfigs({ configPaths: [configPath], dryRun, buildOnly }))[0],
      "loaded config missing",
    );
  const { plugins } = loaded;
  const settings = loadedSettings(loaded);

  const configDir = path.dirname(settings.path);
  const cacheManager = await createProjectCacheManager({
    configDir,
    enabled: !noCache,
    cacheDir,
  });
  const pluginManager = plugins.length > 0 ? new PluginManager(plugins) : undefined;
  const loadParams = {
    pluginManager,
    bundleCache: cacheManager.bundleCache,
    client,
    workspaceId,
    expectedLocalStaticWebsiteNames,
  };

  // Generated types are derived from config/TailorDB shape, not `env`, so a
  // reload reusing `previous` would regenerate identical output.
  if (!previous) {
    const typeDefinitions = await withSpan("build.generateUserTypes", () =>
      loaded.kind === "config"
        ? generateUserTypes({ config: loaded.config, configPath: loaded.config.path })
        : generateWorkspaceUserTypes({ workspace: loaded.workspace }),
    );
    reportDeployProgress({
      type: "typeDefinitionsGenerated",
      configPath: settings.path,
      result: typeDefinitions,
    });
  }

  try {
    if (loaded.kind === "workspace") {
      const { workspace } = loaded;
      const result = await withSpan("build.loadWorkspace", () =>
        loadWorkspace({
          ...loadParams,
          workspace,
          previous: previous && {
            ...previous,
            services: {
              ...previous.application,
              settings: previous.config,
              envOverrides: previous.envOverrides,
            },
          },
        }),
      );
      const { services } = result;
      const applications = workspaceDeployApplications(workspace.apps);
      assertHttpAdaptersHaveOneApplication(services, applications);
      return {
        plugins,
        source: { kind: "workspace", workspace },
        config: services.settings,
        application: services,
        envOverrides: services.envOverrides,
        owner: { kind: "workspace" },
        applications,
        ...bundlesOf(result),
      };
    }

    const { config } = loaded;
    const result = await withSpan("build.loadApplication", () =>
      loadApplication({
        ...loadParams,
        config,
        previous:
          previous?.source.kind === "config"
            ? { ...previous, application: previous.source.application }
            : undefined,
      }),
    );
    const { application } = result;
    return {
      plugins,
      source: { kind: "config", config, application },
      config,
      application,
      envOverrides: NO_ENV_OVERRIDES,
      owner: applicationOwner(application),
      applications: [deployApplicationOf(application)],
      ...bundlesOf(result),
    };
  } finally {
    cacheManager.finalize();
  }
}

/**
 * Stop a workspace config whose HTTP adapters have no single application to run on.
 * @param services - The workspace's services
 * @param applications - The applications the workspace deploys
 */
export function assertHttpAdaptersHaveOneApplication(
  services: Pick<ConfigServices, "httpAdapterService">,
  applications: ReadonlyArray<DeployApplication>,
): void {
  if ((services.httpAdapterService?.adapters.length ?? 0) === 0 || applications.length === 1) {
    return;
  }
  const names = applications.map(({ name }) => name);
  throw CLIError({
    code: "HTTP_ADAPTER_MULTIPLE_APPLICATIONS",
    message: `HTTP adapters run on the application of a workspace config, but its apps lists ${names.length === 0 ? "none" : `${names.length}: ${names.join(", ")}`}.`,
    suggestion: "Keep one application in apps, or remove httpAdapter from the workspace config.",
    context: { applications: names },
  });
}

type TargetBundles = Pick<
  BuiltDeploymentTarget,
  "workflowBuildResult" | "httpAdapterBuildResult" | "bundledScripts" | "reusableBuildState"
>;

function bundlesOf(result: Omit<LoadWorkspaceResult, "services">): TargetBundles {
  return {
    workflowBuildResult: result.workflowBuildResult,
    httpAdapterBuildResult: result.httpAdapterBuildResult,
    bundledScripts: result.bundledScripts,
    reusableBuildState: result.reusableBuildState,
  };
}

function resolveExistingConfigPath(configPath: string | undefined): string | undefined {
  const foundPath = loadConfigPath(configPath);
  if (!foundPath) return undefined;

  const resolvedPath = path.resolve(process.cwd(), foundPath);
  return fs.existsSync(resolvedPath) ? resolvedPath : undefined;
}

function existingConfigPaths(configPaths: ReadonlyArray<string | undefined>): string[] {
  const resolved = configPaths.map(resolveExistingConfigPath);
  return [...new Set(resolved.filter((configPath) => configPath !== undefined))];
}

// Configs governed by a lock file resolve their id after the module is loaded
// (the lock is compared against the id the module evaluates to), so only
// lock-less configs are prepared here.
async function prepareDeployConfigs(params: LoadDeployConfigsParams): Promise<void> {
  const { configPaths, dryRun, buildOnly } = params;
  if (buildOnly) return;

  await Promise.all(
    existingConfigPaths(configPaths).map((configPath) =>
      withSpan("build.prepareConfig", async () => {
        if (findAppIdLock(configPath) !== null) return;
        const ensured = await ensureConfigIdForDeploy({ configPath, dryRun, buildOnly });
        if (ensured?.injected) {
          reportDeployProgress({ type: "appIdInjected", configPath, id: ensured.id });
        }
      }),
    ),
  );
}

async function loadPreparedDeployConfig(
  params: LoadDeployConfigParams,
): Promise<LoadedDeployConfig> {
  return withSpan("build.loadConfig", () => loadConfigFile(params.configPath));
}

/**
 * Start an evaluation of the configs that evaluates project files again (on Node.js only) and has
 * a wait point scope of its own.
 */
export function beginConfigEvaluation(): void {
  beginUserModuleRun();
  beginWaitPointScope();
}

// Waits for every config, so that none is still loading when a failed evaluation is followed by another.
async function evaluateDeployConfigs(
  params: LoadDeployConfigsParams,
): Promise<LoadedDeployConfig[]> {
  const results = await Promise.allSettled(
    params.configPaths.map((configPath) => loadPreparedDeployConfig({ ...params, configPath })),
  );
  return results.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}

function assertWorkspaceConfigAlone(loaded: ReadonlyArray<LoadedDeployConfig>): void {
  if (loaded.length < 2) return;
  const workspace = loaded.find((entry) => entry.kind === "workspace");
  if (!workspace) return;
  throw CLIError({
    code: "DEPLOY_WORKSPACE_CONFIG_WITH_OTHERS",
    message: `A config defined with defineWorkspace() or defineApp() deploys alone, but \`configPath\` / \`--config\` also names ${loaded.length - 1} other config(s).`,
    suggestion: "Deploy the workspace config on its own, or move the other configs into it.",
    context: { configPath: workspace.workspace.path },
    command: "deploy",
  });
}

type ResolveDeployAppIdsParams = {
  loaded: ReadonlyArray<LoadedDeployConfig>;
  dryRun: boolean;
  buildOnly: boolean;
  confirmAppIdMove?: AppIdMoveConfirmation | undefined;
};

async function resolveDeployAppIds(
  params: ResolveDeployAppIdsParams,
): Promise<LoadedDeployConfig[]> {
  const { loaded, dryRun, buildOnly, confirmAppIdMove } = params;
  // build-only never reaches the platform, so ownership does not apply.
  if (buildOnly) return [...loaded];

  const resolved = [...loaded];
  const byLockRoot = new Map<string, { lock: AppIdLock; indexes: number[] }>();
  loaded.forEach((entry, index) => {
    if (entry.kind === "workspace") return;
    const lock = findAppIdLock(entry.config.path);
    if (lock === null) {
      warnMissingAppId(entry.config.id, entry.config.path);
      return;
    }
    const group = byLockRoot.get(lock.root) ?? { lock, indexes: [] };
    group.indexes.push(index);
    byLockRoot.set(lock.root, group);
  });

  const mode = appIdPlanModeForDeploy(dryRun);
  for (const { lock, indexes } of byLockRoot.values()) {
    const plan = await resolveLockedAppIds({
      lock,
      mode,
      entries: indexes.map((index) => {
        const { config } = loadedApplicationConfig(loaded, index);
        return { configPath: config.path, configId: config.id };
      }),
      confirmMove: confirmAppIdMove,
    });
    for (const recorded of plan.recorded) {
      reportDeployProgress({ type: "appIdRecorded", ...recorded });
    }
    for (const key of plan.movedToLock) {
      reportDeployProgress({ type: "appIdMovedToLock", key });
    }
    indexes.forEach((index, position) => {
      const entry = loadedApplicationConfig(loaded, index);
      const id = assertDefined(plan.entries[position], "planned app id entry missing").id;
      resolved[index] = { ...entry, config: { ...entry.config, id } };
    });
  }
  return resolved;
}

function loadedApplicationConfig(
  loaded: ReadonlyArray<LoadedDeployConfig>,
  index: number,
): Extract<LoadedDeployConfig, { kind: "config" }> {
  const entry = assertDefined(loaded[index], "loaded config missing");
  if (entry.kind !== "config") throw internalError("expected a defineConfig() config");
  return entry;
}

function withAppIdOf(
  entry: LoadedDeployConfig,
  earlier: LoadedDeployConfig | undefined,
): LoadedDeployConfig {
  if (entry.kind !== "config" || earlier?.kind !== "config") return entry;
  return { ...entry, config: { ...entry.config, id: earlier.config.id } };
}

export async function loadDeployConfigs(
  params: LoadDeployConfigsParams,
): Promise<LoadedDeployConfig[]> {
  await prepareDeployConfigs(params);
  const { appIdsFrom, evaluateConfigs } = params;
  const evaluate = () => evaluateDeployConfigs(params);
  const loaded = evaluateConfigs
    ? await evaluateConfigs(existingConfigPaths(params.configPaths), evaluate)
    : await evaluate();
  assertWorkspaceConfigAlone(loaded);
  if (appIdsFrom) return loaded.map((entry, index) => withAppIdOf(entry, appIdsFrom[index]));
  return resolveDeployAppIds({
    loaded,
    dryRun: params.dryRun,
    buildOnly: params.buildOnly,
    confirmAppIdMove: params.confirmAppIdMove,
  });
}

export async function buildDeploymentTargets(
  params: BuildDeploymentTargetsParams,
): Promise<BuiltDeploymentTarget[]> {
  const {
    configPaths,
    loadedConfigs: providedLoadedConfigs,
    buildTarget,
    previousTargets,
    ...targetParams
  } = params;
  if (
    providedLoadedConfigs !== undefined &&
    (providedLoadedConfigs.length !== configPaths.length ||
      configPaths.some((_, index) => providedLoadedConfigs[index] === undefined))
  ) {
    throw internalError("loadedConfigs must contain exactly one entry for every configPath");
  }
  const loadedConfigs =
    buildTarget === undefined && providedLoadedConfigs === undefined
      ? await loadDeployConfigs({
          configPaths,
          dryRun: params.dryRun,
          buildOnly: params.buildOnly,
        })
      : providedLoadedConfigs;
  const build = buildTarget ?? buildDeploymentTarget;

  return Promise.all(
    configPaths.map((configPath, index) =>
      build({
        ...targetParams,
        configPath,
        loadedConfig: loadedConfigs?.[index],
        previous: previousTargets?.[index],
      }),
    ),
  );
}
