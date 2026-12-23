import * as path from "pathe";
import { getDistDir } from "#/cli/bundler/dist-dir";
import {
  tailorDBTypeNameGroupsOf,
  type LoadedConfig,
  type LoadedWorkspaceConfig,
} from "#/cli/config/config-loader";
import { createExecutorService, type ExecutorService } from "#/cli/services/executor/service";
import { generatePluginExecutorFiles } from "#/cli/services/plugin-executor-generator";
import { generatePluginTableFiles } from "#/cli/services/plugin-table-generator";
import { assertUniqueLocalTailorDBTypeNames } from "#/cli/services/tailordb/type-name-validation";
import type { TailorDBService } from "#/cli/services/tailordb/service";
import type { PluginManager } from "#/plugin/manager";

/** Options for {@link loadTailorDBTypes}. */
interface LoadTailorDBTypesOptions {
  /** Config whose applications must each see a table name in one namespace only, or undefined to skip that check. */
  checkTypeNamesOf: LoadedConfig | LoadedWorkspaceConfig | undefined;
}

/**
 * Load the tables of TailorDB services, including those plugins generate.
 * @param tailorDBServices - TailorDB services to load
 * @param options - Loading options
 */
export async function loadTailorDBTypes(
  tailorDBServices: ReadonlyArray<TailorDBService>,
  options: LoadTailorDBTypesOptions,
): Promise<void> {
  for (const service of tailorDBServices) {
    await service.loadTypes();
    await service.processNamespacePlugins();
  }
  if (options.checkTypeNamesOf) {
    assertUniqueLocalTailorDBTypeNames({
      tailorDBServices,
      groups: tailorDBTypeNameGroupsOf(options.checkTypeNamesOf),
    });
  }
}

function generatePluginFiles(
  pluginManager: PluginManager,
  tailorDBServices: ReadonlyArray<TailorDBService>,
  configPath: string,
): string[] {
  const sourceTableInfoMap = new Map(
    tailorDBServices.map((db) => [
      db.namespace,
      new Map(
        Object.entries(db.typeSourceInfo).flatMap(([tableName, sourceInfo]) =>
          sourceInfo.filePath
            ? [[tableName, { filePath: sourceInfo.filePath, exportName: sourceInfo.exportName }]]
            : [],
        ),
      ),
    ]),
  );

  return pluginManager.generatePluginFiles({
    outputDir: path.join(getDistDir(), "plugin"),
    sourceTableInfoMap,
    configPath,
    tableGenerator: generatePluginTableFiles,
    executorGenerator: generatePluginExecutorFiles,
  });
}

/** Parameters for {@link definePluginExecutors}. */
interface DefinePluginExecutorsParams {
  /** Executor service the config defines */
  executorService: ExecutorService | undefined;
  /** Plugin manager the TailorDB services were loaded through */
  pluginManager: PluginManager | undefined;
  /** Loaded TailorDB services */
  tailorDBServices: ReadonlyArray<TailorDBService>;
  /** Path to the config file */
  configPath: string;
}

/** Result of {@link definePluginExecutors}. */
interface DefinedPluginExecutors {
  /** The config's executor service, or one without configured files when only plugins define executors */
  executorService: ExecutorService | undefined;
  /** Generated executor file paths */
  pluginExecutorFiles: string[];
}

/**
 * Write the table and executor files plugins generate, and define the service that loads the executors.
 * Call after {@link loadTailorDBTypes}, which runs the plugins.
 * @param params - The defined services and the plugin manager
 * @returns The executor service and the generated executor files
 */
export function definePluginExecutors(params: DefinePluginExecutorsParams): DefinedPluginExecutors {
  const { pluginManager, tailorDBServices, configPath } = params;
  const pluginExecutorFiles = pluginManager
    ? generatePluginFiles(pluginManager, tailorDBServices, configPath)
    : [];
  const executorService =
    params.executorService ??
    (pluginExecutorFiles.length > 0
      ? createExecutorService({ config: { files: [] }, baseDir: path.dirname(configPath) })
      : undefined);
  return { executorService, pluginExecutorFiles };
}

/**
 * Load the executors the config defines and those plugins generated.
 * @param executorService - Executor service to load into; without one, nothing loads
 * @param pluginExecutorFiles - Generated executor file paths
 */
export async function loadExecutorDefinitions(
  executorService: ExecutorService | undefined,
  pluginExecutorFiles: readonly string[],
): Promise<void> {
  if (!executorService) return;
  await executorService.loadExecutors();
  if (pluginExecutorFiles.length > 0) {
    await executorService.loadPluginExecutorFiles([...pluginExecutorFiles]);
  }
}
