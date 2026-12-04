import * as fs from "node:fs";
import { findUpSync } from "find-up-simple";
import * as path from "pathe";
import { hashFile } from "#/cli/cache/hasher";
import { createCacheManager } from "#/cli/cache/manager";
import { authHookFunctionName } from "#/cli/commands/deploy/function-registry";
import { loadApplication, type Application } from "#/cli/services/application";
import {
  configKindUnsupportedError,
  loadConfigFile,
  type LoadedConfig,
} from "#/cli/shared/config-loader";
import { getDistDir } from "#/cli/shared/dist-dir";
import { readPackageJson } from "#/cli/shared/package-json";
import { resolverBundleKey } from "#/cli/shared/resolver-bundle-key";
import { beginUserModuleRun } from "#/cli/shared/user-modules";
import { PluginManager } from "#/plugin/manager";
import { mergeCodeGraph, type FunctionBundle } from "./code-graph";
import { buildConfigGraph } from "./config-graph";
import { nodeId, type AppGraph } from "./graph";
import type { BundledScripts } from "#/cli/commands/deploy/function-registry-types";

export interface AnalyzeApplicationOptions {
  /** Path to the config file. Defaults to searching from the current directory. */
  configPath?: string;
}

const LOCKFILES = ["pnpm-lock.yaml", "package-lock.json", "yarn.lock", "bun.lock"];

async function createBundleCacheManager(configDir: string) {
  const lockfilePath = LOCKFILES.map((name) => findUpSync(name, { cwd: configDir })).find(
    (found) => found !== undefined,
  );
  return createCacheManager({
    cacheDir: path.resolve(getDistDir(), "cache"),
    sdkVersion: (await readPackageJson()).version ?? "unknown",
    lockfileHash: lockfilePath ? hashFile(lockfilePath) : undefined,
  });
}

function functionBundlesOf(application: Application, scripts: BundledScripts): FunctionBundle[] {
  const bundles: FunctionBundle[] = [];
  const add = (id: string, code: string | undefined) => {
    if (code !== undefined) bundles.push({ nodeId: id, code });
  };
  for (const service of application.resolverServices) {
    for (const { name } of Object.values(service.resolvers)) {
      add(
        nodeId("resolver", service.namespace, name),
        scripts.resolvers.get(resolverBundleKey(service.namespace, name)),
      );
    }
  }
  for (const [name, code] of scripts.executors) add(nodeId("executor", name), code);
  for (const [name, code] of scripts.workflowJobs) add(nodeId("workflowJob", name), code);
  for (const { config } of application.authServices) {
    add(
      nodeId("authHook", config.name, "beforeLogin"),
      scripts.authHooks.get(authHookFunctionName(config.name, "before-login")),
    );
  }
  return bundles;
}

function realpathOrSelf(dir: string): string {
  try {
    return path.normalize(fs.realpathSync(dir));
  } catch {
    return dir;
  }
}

/**
 * Analyze an application into a graph of its resources and how they use each other,
 * combining what the configuration declares with the references found in function code.
 * Functions are bundled locally as `deploy` bundles them; no workspace is contacted.
 * A config defined with `defineWorkspace()` or `defineApp()` is rejected with `CONFIG_KIND_UNSUPPORTED`.
 *
 * **Beta:** This API may change in future releases.
 * @param options - Analysis options
 * @returns The application graph
 */
export async function analyzeApplication(
  options: AnalyzeApplicationOptions = {},
): Promise<AppGraph> {
  beginUserModuleRun();
  const loaded = await loadConfigFile(options.configPath);
  if (loaded.kind === "workspace") {
    throw configKindUnsupportedError(loaded.workspace, {
      message:
        "Analyzing an application does not support a config defined with defineWorkspace() or defineApp() yet.",
    });
  }
  const { config, plugins } = loaded;
  const configDir = path.dirname(config.path);
  const withSourcemap: LoadedConfig = {
    ...config,
    buildOptions: { ...config.buildOptions, inlineSourcemap: true },
  };

  const cacheManager = await createBundleCacheManager(configDir);
  const { application, bundledScripts } = await loadApplication({
    config: withSourcemap,
    pluginManager: plugins.length > 0 ? new PluginManager(plugins) : undefined,
    bundleCache: cacheManager.bundleCache,
  }).finally(() => cacheManager.finalize());

  return mergeCodeGraph(
    { name: application.name },
    buildConfigGraph(application, configDir),
    functionBundlesOf(application, bundledScripts),
    realpathOrSelf(configDir),
  );
}
