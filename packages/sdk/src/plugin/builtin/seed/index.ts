import * as path from "pathe";
import { assertDefined } from "#/utils/assert";
import {
  namesSharedAcrossNamespaces,
  qualifiedTailorDBTypeName,
} from "#/utils/tailordb-type-names";
import { processIdpUsers, generateIdpUserSchemaFile } from "./idp-user-processor";
import {
  processLinesDb,
  generateLinesDbSchemaFile,
  generateLinesDbSchemaFileWithPluginAPI,
  type PluginSchemaParams,
} from "./lines-db-processor";
import type { GeneratorResult, Plugin, TailorDBReadyContext } from "#/plugin/types";

/** Unique identifier for the seed generator plugin. */
export const SeedGeneratorID = "@tailor-platform/seed";

type DisableIdpUserSyncDirections = {
  /**
   * Skip emitting the foreign key from `<userProfile>.<usernameField>` to
   * `_User.name`. Defaults to `false` (FK emitted).
   *
   * Set to `true` to seed pre-registration states such as
   * invited-but-not-registered users.
   */
  userToIdp?: boolean;
  /**
   * Skip emitting the foreign key from `_User.name` to
   * `<userProfile>.<usernameField>`. Defaults to `false` (FK emitted).
   *
   * Set to `true` to seed `_User` rows that do not yet have a corresponding
   * userProfile row.
   */
  idpToUser?: boolean;
};

export type SeedPluginOptions = {
  distPath: string;
  /** Machine user the seed runs as, by name or with its Auth service as `{ namespace, machineUserName }`. */
  machineUserName?: string | { namespace: string; machineUserName: string };
  /**
   * Disable individual `_User <-> userProfile` foreign keys emitted into
   * the generated seed schema. Both directions are emitted by default.
   *
   * Set a direction to `true` to relax it — for example to seed invited
   * users that do not yet have an IdP credential.
   */
  disableIdpUserSync?: DisableIdpUserSyncDirections;
  /**
   * Named combinations of datasets, so `tailor seed apply --dataset preview`
   * stands for every dataset directory the name lists. A dataset directory is
   * a directory under `<distPath>/data/` holding JSONL files for some of the
   * tables; its rows are applied on top of the rows in `<distPath>/data/`.
   * @example { preview: ["cogs", "shipments"], dev: ["local"] }
   */
  datasets?: Record<string, readonly string[]>;
  /**
   * Options per dataset directory under `<distPath>/data/`, keyed by directory name.
   * A command-line flag such as `--upsert` or `--upsert=false` overrides them.
   * @example { master: { upsert: true }, local: { upsert: false } }
   */
  directoryOptions?: Record<string, SeedDirectoryOptions>;
  /**
   * Defaults for every run, for the base seed data and any directory without its own option.
   * A command-line flag overrides them.
   * @example { upsert: true, skipIdp: true }
   */
  defaults?: SeedRunDefaults;
};

export type SeedDirectoryOptions = {
  /** Apply the rows of this directory with `--upsert`, and require an id in them on validation. */
  upsert?: boolean;
};

export type SeedRunDefaults = {
  /** Default for `--upsert`. */
  upsert?: boolean;
  /** Default for `--truncate`. */
  truncate?: boolean;
  /** Default for `--skip-idp`. */
  skipIdp?: boolean;
  /** Default for `--no-base`. */
  noBase?: boolean;
};

declare module "@tailor-platform/sdk/plugin" {
  interface PluginConfigRegistry {
    "@tailor-platform/seed": SeedPluginOptions;
  }
}

function resolveIdpUserSyncFKs(option: SeedPluginOptions["disableIdpUserSync"]): {
  emitUserToIdpFK: boolean;
  emitIdpToUserFK: boolean;
} {
  return {
    emitUserToIdpFK: !(option?.userToIdp ?? false),
    emitIdpToUserFK: !(option?.idpToUser ?? false),
  };
}

/**
 * Plugin that generates seed data and schema files consumed by the
 * `tailor seed` commands (@tailor-platform/sdk-plugin-seed).
 * @param options - Plugin options
 * @param options.distPath - Output directory path for generated seed files
 * @param options.machineUserName - Default machine user name for authentication
 * @param options.disableIdpUserSync - Skip emitting individual `_User <-> userProfile` foreign keys. Both directions are emitted by default; set a direction to `true` to relax that side.
 * @param options.datasets - Named combinations of dataset directories under `<distPath>/data/`, selected with `tailor seed apply --dataset <name>`.
 * @returns Plugin instance with onTailorDBReady hook
 */
export function seedPlugin(options: SeedPluginOptions): Plugin<unknown, SeedPluginOptions> {
  return {
    id: SeedGeneratorID,
    description: "Generates seed data and schema files for the tailor seed CLI plugin",
    pluginConfig: options,

    async onTailorDBReady(ctx: TailorDBReadyContext<SeedPluginOptions>): Promise<GeneratorResult> {
      const files: GeneratorResult["files"] = [];
      const outputDir = path.resolve(path.dirname(ctx.configPath), ctx.pluginConfig.distPath);

      // Process IdP users early so we can add reverse FK to the user profile types
      const idpUsers = processIdpUsers(Object.values(ctx.auths));
      const idpUserSyncFKs = resolveIdpUserSyncFKs(ctx.pluginConfig.disableIdpUserSync);

      const sharedTypeNames = namesSharedAcrossNamespaces(
        ctx.tailordb.map((ns) => Object.keys(ns.tables)),
      );

      for (const ns of ctx.tailordb) {
        const fileStemOf = (typeName: string) =>
          qualifiedTailorDBTypeName(ns.namespace, typeName, sharedTypeNames);
        for (const [tableName, type] of Object.entries(ns.tables)) {
          const source = assertDefined(
            ns.sourceInfo.get(tableName),
            `source info missing for table: ${tableName}`,
          );
          const linesDb = processLinesDb(type, source);
          linesDb.foreignKeys = linesDb.foreignKeys.map((foreignKey) => ({
            ...foreignKey,
            references: {
              ...foreignKey.references,
              table: fileStemOf(foreignKey.references.table),
            },
          }));
          const fileStem = fileStemOf(tableName);
          // lines-db keeps the indexes of every table in one namespace and skips a repeated name.
          if (fileStem !== tableName) {
            linesDb.indexes = linesDb.indexes.map((index) => ({
              ...index,
              name: `${ns.namespace}.${index.name}`,
            }));
          }

          // Add reverse FK from userProfile table to _User (opt-out via disableIdpUserSync.userToIdp: true).
          // A table whose users are spread over several IdPs cannot reference any one of them.
          const usernameReferences = idpUsers.flatMap((idpUser) =>
            idpUser.userProfiles
              .filter(
                (profile) =>
                  profile.userTableName === tableName &&
                  (profile.userTableNamespace === undefined ||
                    profile.userTableNamespace === ns.namespace),
              )
              .map((profile) => ({ column: profile.usernameField, idpUser })),
          );
          const [usernameReference] = usernameReferences;
          if (
            idpUserSyncFKs.emitUserToIdpFK &&
            usernameReference &&
            usernameReferences.length === 1
          ) {
            linesDb.foreignKeys.push({
              column: usernameReference.column,
              references: {
                table: usernameReference.idpUser.name,
                column: "name",
              },
            });
          }

          // Generate empty JSONL data file
          files.push({
            path: path.join(outputDir, "data", `${fileStem}.jsonl`),
            content: "",
            skipIfExists: true,
          });

          const schemaOutputPath = path.join(outputDir, "data", `${fileStem}.schema.ts`);

          // Plugin-generated table: use getGeneratedTable API
          if (linesDb.pluginSource && linesDb.pluginSource.pluginImportPath) {
            // Build original type import path
            let originalImportPath: string | undefined;
            if (linesDb.pluginSource.originalFilePath && linesDb.pluginSource.originalExportName) {
              const relativePath = path.relative(
                path.dirname(schemaOutputPath),
                linesDb.pluginSource.originalFilePath,
              );
              originalImportPath = relativePath.replace(/\.ts$/, "").startsWith(".")
                ? relativePath.replace(/\.ts$/, "")
                : `./${relativePath.replace(/\.ts$/, "")}`;
            }

            // Compute relative path from schema output to config file
            const configImportPath = path.relative(path.dirname(schemaOutputPath), ctx.configPath);

            const params: PluginSchemaParams = {
              configImportPath,
              originalImportPath,
              namespace: ns.namespace,
            };

            const schemaContent = generateLinesDbSchemaFileWithPluginAPI(linesDb, params);

            files.push({
              path: schemaOutputPath,
              content: schemaContent,
            });
          } else {
            // User-defined type: import from source file
            const relativePath = path.relative(path.dirname(schemaOutputPath), linesDb.importPath);
            const typeImportPath = relativePath.replace(/\.ts$/, "").startsWith(".")
              ? relativePath.replace(/\.ts$/, "")
              : `./${relativePath.replace(/\.ts$/, "")}`;
            // A table with plugins attached may carry fields the source file does not
            // declare, so its schema loads the table through the config.
            const hasPlugins = (ns.pluginAttachments.get(tableName)?.length ?? 0) > 0;
            const configImportPath = hasPlugins
              ? path.relative(path.dirname(schemaOutputPath), ctx.configPath)
              : undefined;
            const schemaContent = generateLinesDbSchemaFile(linesDb, {
              typeImportPath,
              configImportPath,
            });

            files.push({
              path: schemaOutputPath,
              content: schemaContent,
            });
          }
        }
      }

      for (const idpUser of idpUsers) {
        // Generate empty JSONL data file
        files.push({
          path: path.join(outputDir, "data", `${idpUser.name}.jsonl`),
          content: "",
          skipIfExists: true,
        });

        // Generate schema file with foreign key (opt-out via disableIdpUserSync.idpToUser: true).
        // A user of an IdP with several userProfile tables has a row in any one of them.
        const [profile] = idpUser.userProfiles;
        const referencesProfile =
          idpUserSyncFKs.emitIdpToUserFK && idpUser.userProfiles.length === 1;
        files.push({
          path: path.join(outputDir, "data", `${idpUser.name}.schema.ts`),
          content: generateIdpUserSchemaFile({
            entityName: idpUser.name,
            userProfile:
              profile && referencesProfile
                ? {
                    usernameField: profile.usernameField,
                    userTableName:
                      profile.userTableNamespace === undefined
                        ? profile.userTableName
                        : qualifiedTailorDBTypeName(
                            profile.userTableNamespace,
                            profile.userTableName,
                            sharedTypeNames,
                          ),
                  }
                : undefined,
          }),
        });
      }

      return { files };
    },
  };
}
