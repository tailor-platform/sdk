import * as path from "pathe";
import { resolveTSConfigWithFallback } from "#/cli/bundler/resolve-tsconfig";
import { importUserModule } from "#/cli/config/user-modules";
import { CLIError } from "#/cli/errors/errors";
import {
  assertUniqueDefinitionNames,
  atUserModule,
  definitionInvalidError,
} from "#/cli/errors/validation-errors";
import { reportWarning } from "#/cli/errors/warnings";
import { flattenZodIssues, formatIssueList } from "#/cli/errors/zod-issues";
import { loadFilesWithIgnores } from "#/cli/services/file-loader";
import { logger, styles } from "#/cli/ui/logger";
import {
  pickTailorDBTypeSchemaKeys,
  stripTailorDBTypeBuilderHelpers,
} from "#/parser/service/tailordb/builder-helpers";
import { parseTypes, TailorDBTypeSchema } from "#/parser/service/tailordb/index";
import {
  findMissingPermissionConfig,
  findOmittedPermitRules,
} from "#/parser/service/tailordb/permission";
import { getRawPluginTableName } from "#/plugin/guards";
import { assertDefined } from "#/utils/assert";
import { isSdkBranded } from "#/utils/brand";
import { precompileTailorDBTypeScripts } from "./hooks-validate-bundler";
import { formatTailorDBTypeSourceInfo, tailorDBTypeDefinitionSource } from "./type-name-validation";
import type {
  TypeSourceInfo,
  TypeSourceInfoEntry,
  TailorDBType,
} from "#/parser/service/tailordb/types";
import type { PluginManager } from "#/plugin/manager";
import type { PluginAttachment } from "#/plugin/types";
import type { EffectiveDateDefault } from "#/runtime/types";
import type {
  TailorDBServiceConfig,
  TailorDBTypeRaw as TailorDBTypeSchemaOutput,
} from "#/types/tailordb.generated";

export type TailorDBService = {
  readonly namespace: string;
  readonly config: TailorDBServiceConfig;
  readonly types: Readonly<Record<string, TailorDBType>>;
  readonly typeSourceInfo: Readonly<TypeSourceInfo>;
  readonly pluginAttachments: ReadonlyMap<string, readonly PluginAttachment[]>;
  loadTypes: () => Promise<Record<string, TailorDBType> | undefined>;
  processNamespacePlugins: () => Promise<void>;
};

/**
 * Parameters for creating a TailorDBService
 */
export interface CreateTailorDBServiceParams {
  /** The namespace for this TailorDB service */
  namespace: string;
  /** The TailorDB service configuration */
  config: TailorDBServiceConfig;
  /** Plugin manager for processing plugins */
  pluginManager?: PluginManager | undefined;
  /** Directory the config's file patterns are resolved against */
  baseDir: string;
  /** Representation applied to `t` date fields that omit `as` in hook and validator scripts */
  dateDefault?: EffectiveDateDefault | undefined;
  /** Bundle each table's hook and validator scripts while loading. Defaults to `true`; turn it off when only the table definitions are read. */
  precompileScripts?: boolean | undefined;
}

/**
 * List the namespaces whose loaded tables include a table.
 * @param tailorDBServices - TailorDB services, after `loadTypes()`
 * @param tableName - Name of the table
 * @returns Namespaces that define the table, in the order of `tailorDBServices`
 */
export function tailorDBNamespacesDefining(
  tailorDBServices: ReadonlyArray<Pick<TailorDBService, "namespace" | "types">>,
  tableName: string,
): string[] {
  return tailorDBServices
    .filter((service) => Object.hasOwn(service.types, tableName))
    .map((service) => service.namespace);
}

/**
 * Creates a new TailorDBService instance.
 * @param params - Parameters for creating the service
 * @returns A new TailorDBService instance
 */
export function createTailorDBService(params: CreateTailorDBServiceParams): TailorDBService {
  const {
    namespace,
    config,
    pluginManager,
    baseDir,
    dateDefault = "legacy",
    precompileScripts = true,
  } = params;
  type TailorDBTypesByName = Record<string, TailorDBTypeSchemaOutput>;
  const createRawTypesByName = (): TailorDBTypesByName =>
    Object.create(null) as TailorDBTypesByName;
  const rawTypes = Object.create(null) as Record<string, TailorDBTypesByName>;
  let types: Record<string, TailorDBType> = {};
  const typeSourceInfo = Object.create(null) as TypeSourceInfo;
  const pluginAttachments: Map<string, PluginAttachment[]> = new Map();
  let registrations: { rawTypesKey: string; tableName: string; sourceInfo: TypeSourceInfoEntry }[] =
    [];
  let loadPromise: Promise<Record<string, TailorDBType> | undefined> | undefined;

  const registerRawType = (
    rawTypesKey: string,
    tableName: string,
    type: TailorDBTypeSchemaOutput,
    sourceInfo: TypeSourceInfoEntry,
  ): void => {
    registrations.push({ rawTypesKey, tableName, sourceInfo });
    if (Object.hasOwn(typeSourceInfo, tableName)) {
      return;
    }

    assertDefined(rawTypes[rawTypesKey], `raw table entry missing for key: ${rawTypesKey}`)[
      tableName
    ] = type;
    typeSourceInfo[tableName] = sourceInfo;
  };

  const assertUniqueTypeNames = (): void => {
    assertUniqueDefinitionNames({
      kind: "tailordb-type",
      namespace,
      definitions: registrations.map(({ tableName, sourceInfo }) => ({
        name: tableName,
        ...tailorDBTypeDefinitionSource(sourceInfo),
      })),
    });
  };

  // Plugin-emitted tables are runtime values the schema has never seen, unlike
  // user tables which are parsed in loadTypeFile; validate them here so a
  // malformed table fails with the offending plugin named instead of crashing
  // (or silently passing) during permission normalization.
  const parsePluginTable = (table: unknown, origin: string): TailorDBTypeSchemaOutput => {
    const result = TailorDBTypeSchema.safeParse(pickTailorDBTypeSchemaKeys(table));
    if (!result.success) {
      const issues = flattenZodIssues(result.error.issues);
      throw CLIError({
        code: "PLUGIN_TABLE_INVALID",
        message: `TailorDB table ${origin} in TailorDB service "${namespace}" failed schema validation:\n${formatIssueList(issues)}`,
        context: { namespace, issues },
        cause: result.error,
      });
    }
    return result.data;
  };

  const parseGeneratedTable = (table: unknown, origin: string): TailorDBTypeSchemaOutput => {
    const parsed = parsePluginTable(table, origin);
    if (parsed.metadata.replication !== undefined) {
      throw CLIError({
        code: "PLUGIN_TABLE_INVALID",
        message: `TailorDB table ${origin} in TailorDB service "${namespace}" calls .replication(), which a plugin cannot call on a table it generates`,
        suggestion: `Remove .replication() from the table in the plugin, or update the plugin. To replicate the table, list it in the pluginTables of a replication in db.${namespace}.replications.`,
        context: {
          namespace,
          issues: [
            {
              path: ["metadata", "replication"],
              message: "A plugin cannot call .replication() on a table it generates",
            },
          ],
        },
      });
    }
    return parsed;
  };

  const describeGeneratedTable = (name: unknown, kind: string, pluginId: string): string => {
    const namePart = typeof name === "string" && name.length > 0 ? `"${name}" ` : "";
    return `${namePart}generated as "${kind}" by plugin "${pluginId}"`;
  };

  const doParseTypes = (): void => {
    const allTypes = createRawTypesByName();
    for (const fileTypes of Object.values(rawTypes)) {
      for (const [tableName, type] of Object.entries(fileTypes)) {
        allTypes[tableName] = type;
      }
    }

    types = parseTypes(allTypes, namespace, typeSourceInfo, dateDefault);
  };

  // Warn about object-format permission rules that omit `permit`. Those default
  // to "deny" (unlike the array shorthand, which defaults to "allow"), an easy
  // way to accidentally lock out access the rule was meant to grant.
  const warnOmittedPermit = (): void => {
    for (const fileTypes of Object.values(rawTypes)) {
      for (const [tableName, type] of Object.entries(fileTypes)) {
        const locations = findOmittedPermitRules(type.metadata.permissions);
        if (locations.length > 0) {
          reportWarning({
            type: "tailordbPermitOmitted",
            message: `TailorDB table "${tableName}" has permission rule(s) ${locations.join(", ")} in object form without an explicit "permit"; they default to "deny". Set permit: true (allow) or permit: false (deny) to silence this warning.`,
            context: { namespace, table: tableName, rules: locations },
          });
        }
      }
    }
  };

  // Require .permission()/.gqlPermission() to be set explicitly. TailorDB
  // fails closed for record operations without a .permission(), producing an
  // opaque "internal error" instead of a clear denial when only
  // .gqlPermission() is set. Catching the omission here, rather than at
  // deploy/insert time, surfaces it while the table is still local.
  const validateRequiredPermissions = (): void => {
    const errors: string[] = [];
    for (const fileTypes of Object.values(rawTypes)) {
      for (const [tableName, type] of Object.entries(fileTypes)) {
        const effectiveGqlOperations =
          type.metadata.settings?.gqlOperations ?? config.gqlOperations;
        const { missingPermission, missingGqlPermission } = findMissingPermissionConfig(
          type.metadata.permissions,
          effectiveGqlOperations,
        );
        if (!missingPermission && !missingGqlPermission) {
          continue;
        }
        const source = formatTailorDBTypeSourceInfo(typeSourceInfo[tableName]);
        const location = source ? ` (${source})` : "";
        if (missingPermission) {
          errors.push(
            `TailorDB table "${tableName}"${location} has no .permission() configured. TailorDB denies all record operations for tables without permission; call .permission(...) to grant access explicitly.`,
          );
        }
        if (missingGqlPermission) {
          errors.push(
            `TailorDB table "${tableName}"${location} has no .gqlPermission() configured, but GraphQL operations are enabled for it. Call .gqlPermission(...) to grant GraphQL access explicitly, or, if the table has no file fields, turn off all of its GraphQL operations with .features({ gqlOperations: { create: false, update: false, delete: false, read: false } }).`,
          );
        }
      }
    }
    if (errors.length > 0) {
      throw CLIError({
        code: "TAILORDB_PERMISSION_INVALID",
        message: `TailorDB permission configuration errors in service "${namespace}":\n${errors.map((e) => `  - ${e}`).join("\n")}`,
        context: { namespace, errors },
      });
    }
  };

  /**
   * Process plugins for a table and add generated tables to rawTypes
   * @param rawTable - The raw TailorDB table being processed
   * @param attachments - Plugin attachments for this table
   * @param sourceFilePath - The file path where the table was loaded from
   */
  const processPluginsForTable = async (
    rawTable: TailorDBTypeSchemaOutput,
    attachments: PluginAttachment[],
    sourceFilePath: string,
  ): Promise<void> => {
    if (!pluginManager) return;

    const { extendedTable, generatedTables, events } =
      await pluginManager.processAttachmentsForTable({
        rawTable,
        attachments,
        namespace,
      });

    // Validate every plugin output before registering any of it, so a failure
    // does not leave partially registered state behind.
    const extendingPluginIds = [
      ...new Set(events.filter((ev) => ev.kind === "extended").map((ev) => ev.pluginId)),
    ];
    const parsedExtendedTable =
      extendedTable === undefined
        ? undefined
        : parsePluginTable(
            extendedTable,
            `"${rawTable.name}" extended by ${extendingPluginIds.length === 1 ? "plugin" : "plugins"} ${extendingPluginIds.map((id) => `"${id}"`).join(", ")}`,
          );
    const parsedGeneratedTables = generatedTables.map((generatedTable) => ({
      ...generatedTable,
      table: parseGeneratedTable(
        generatedTable.table,
        describeGeneratedTable(
          generatedTable.tableName,
          generatedTable.kind,
          generatedTable.pluginId,
        ),
      ),
    }));

    if (parsedExtendedTable) {
      assertDefined(
        rawTypes[sourceFilePath],
        `raw table entry missing for file: ${sourceFilePath}`,
      )[rawTable.name] = parsedExtendedTable;
    }
    for (const generatedTable of parsedGeneratedTables) {
      // Plugin-generated tables don't have a source file.
      // Generators that need to import these tables should generate their own type files.
      const sourceInfo: TypeSourceInfoEntry = {
        exportName: generatedTable.tableName,
        pluginId: generatedTable.pluginId,
        pluginImportPath: generatedTable.pluginImportPath,
        originalFilePath: sourceFilePath,
        originalExportName: typeSourceInfo[rawTable.name]?.exportName || rawTable.name,
        generatedTableKind: generatedTable.kind,
        pluginConfig: generatedTable.pluginConfig,
        namespace,
      };
      registerRawType(sourceFilePath, generatedTable.tableName, generatedTable.table, sourceInfo);
    }
    for (const ev of events) {
      if (ev.kind === "extended") {
        logger.debug(
          `  Extended: ${styles.success(ev.tableName)} with ${styles.highlight(ev.fieldCount.toString())} fields by plugin ${styles.info(ev.pluginId)}`,
        );
      } else {
        logger.debug(
          `  Generated: ${styles.success(ev.tableName)} by plugin ${styles.info(ev.pluginId)}`,
        );
      }
    }
  };

  const loadTypeFile = async (
    typeFile: string,
    tsconfig: string | undefined,
  ): Promise<TailorDBTypesByName> => {
    rawTypes[typeFile] = createRawTypesByName();
    const loadedTypes = createRawTypesByName();
    try {
      const module = await importUserModule(typeFile);

      for (const exportName of Object.keys(module)) {
        const exportedValue = module[exportName];

        const result = TailorDBTypeSchema.safeParse(stripTailorDBTypeBuilderHelpers(exportedValue));
        if (!result.success) {
          if (isSdkBranded(exportedValue, "tailordb-type")) {
            throw definitionInvalidError({
              kind: "tailordb-type",
              file: typeFile,
              exportName,
              error: result.error,
            });
          }
          continue;
        }

        const relativePath = path.relative(process.cwd(), typeFile);
        logger.debug(
          `Type: ${styles.successBright(`"${result.data.name}"`)} loaded from ${styles.path(relativePath)}`,
        );
        if (precompileScripts) {
          await precompileTailorDBTypeScripts(result.data, typeFile, tsconfig, dateDefault);
        }
        loadedTypes[result.data.name] = result.data;
        registerRawType(typeFile, result.data.name, result.data, {
          filePath: typeFile,
          exportName,
        });

        // Process plugins if any
        const rawType = exportedValue as TailorDBTypeSchemaOutput & {
          plugins?: PluginAttachment[] | undefined;
        };
        if (rawType.plugins && Array.isArray(rawType.plugins) && rawType.plugins.length > 0) {
          pluginAttachments.set(rawType.name, [...rawType.plugins]);
          logger.debug(
            `  Plugin attachments: ${styles.info(rawType.plugins.map((p) => p.pluginId).join(", "))}`,
          );

          await processPluginsForTable(rawType, rawType.plugins, typeFile);
        }
      }
    } catch (error) {
      const relativePath = path.relative(process.cwd(), typeFile);
      logger.error(`Failed to load table from ${styles.bold(relativePath)}`);
      throw atUserModule(error, typeFile);
    }
    return loadedTypes;
  };

  return {
    namespace,
    config,
    get types() {
      return types;
    },
    get typeSourceInfo() {
      return typeSourceInfo;
    },
    get pluginAttachments() {
      return pluginAttachments as ReadonlyMap<string, readonly PluginAttachment[]>;
    },
    loadTypes: async () => {
      if (!loadPromise) {
        loadPromise = (async () => {
          if (config.files.length === 0) {
            return undefined;
          }

          const typeFiles = loadFilesWithIgnores(config, baseDir);

          const tsconfig = await resolveTSConfigWithFallback(baseDir);

          logger.debug(
            `Found ${styles.highlight(typeFiles.length.toString())} table files for TailorDB service ${styles.highlight(`"${namespace}"`)}`,
          );

          if (pluginManager) {
            for (const typeFile of typeFiles) {
              await loadTypeFile(typeFile, tsconfig);
            }
          } else {
            await Promise.all(typeFiles.map((typeFile) => loadTypeFile(typeFile, tsconfig)));
          }
          assertUniqueTypeNames();
          doParseTypes();
          warnOmittedPermit();
          validateRequiredPermissions();
          return types;
        })();
      }
      return loadPromise;
    },
    processNamespacePlugins: async () => {
      if (!pluginManager) return;

      const results = await pluginManager.processNamespacePlugins(namespace);
      const pluginGeneratedKey = "__plugin_generated__";

      const successfulResults = results.map(({ pluginId, config, result }) => {
        if (!result.success) {
          throw CLIError({
            code: "PLUGIN_NAMESPACE_HOOK_FAILED",
            message: result.error,
            context: { pluginId, namespace },
          });
        }
        return { pluginId, config, output: result.output };
      });

      // Validate every generated table before mutating rawTypes/typeSourceInfo,
      // so a failure does not leave partially registered state behind.
      const parsedGeneratedTables = successfulResults.flatMap(({ pluginId, config, output }) =>
        Object.entries(output.tables ?? {}).map(([kind, generatedTable]) => ({
          pluginId,
          config,
          kind,
          table: parseGeneratedTable(
            generatedTable,
            describeGeneratedTable(getRawPluginTableName(generatedTable), kind, pluginId),
          ),
        })),
      );

      const hasPreviousGeneratedTables = Object.hasOwn(rawTypes, pluginGeneratedKey);
      const previousGeneratedTables = rawTypes[pluginGeneratedKey];
      const previousGeneratedTableKeys = previousGeneratedTables
        ? Object.keys(previousGeneratedTables)
        : [];
      const hadPreviousGeneratedTables = previousGeneratedTableKeys.length > 0;
      if (hasPreviousGeneratedTables) {
        for (const tableName of previousGeneratedTableKeys) {
          delete typeSourceInfo[tableName];
        }
      }
      rawTypes[pluginGeneratedKey] = createRawTypesByName();
      registrations = registrations.filter(({ rawTypesKey }) => rawTypesKey !== pluginGeneratedKey);

      for (const { pluginId, config, kind, table } of parsedGeneratedTables) {
        const sourceInfo: TypeSourceInfoEntry = {
          exportName: table.name,
          pluginId,
          pluginImportPath: pluginManager.getPluginImportPath(pluginId) ?? "",
          originalFilePath: "",
          originalExportName: "",
          generatedTableKind: kind,
          pluginConfig: config,
          namespace,
        };
        registerRawType(pluginGeneratedKey, table.name, table, sourceInfo);

        logger.debug(
          `  Generated: ${styles.success(table.name)} by namespace plugin ${styles.info(pluginId)}`,
        );
      }

      assertUniqueTypeNames();

      // Re-parse tables to include namespace plugin tables
      if (parsedGeneratedTables.length > 0 || hadPreviousGeneratedTables) {
        doParseTypes();
        validateRequiredPermissions();
      }
    },
  };
}
