import { dirname, resolve } from "pathe";
import { resolvePluginConfig } from "#/plugin/get-plugin-config";
import { generatePGliteSchemaModule } from "./pglite-schema";
import { processKyselyType, generateUnifiedKyselyTypes } from "./type-processor";
import type { Plugin, GeneratorResult, TailorDBReadyContext } from "#/plugin/types";
import type { ColumnTypeOptions } from "#/utils/field-column-type";
import type { KyselyTypeMetadata, KyselyNamespaceMetadata } from "./types";

/** Unique identifier for the Kysely type generator plugin. */
export const KyselyGeneratorID = "@tailor-platform/kysely-type";

/**
 * The column type options the `kyselyTypePlugin` in `plugins` is configured with, so generated code
 * and migration scripts match the types its `db.ts` was generated with.
 * @param plugins - Plugins loaded from the project's config
 * @returns Which opt-in column representations the plugin selects; none when it is not configured
 */
export function resolveKyselyColumnTypes(plugins: readonly Plugin[]): ColumnTypeOptions {
  const options = resolvePluginConfig(plugins, KyselyGeneratorID);
  return { temporal: options?.temporal, decimal: options?.decimal };
}

type KyselyTypePluginOptions = (
  | {
      /** Output file path for generated types. */
      distPath: string;
      contentMapper?: never;
      /**
       * When `true`, generated tables map decimal fields to `Decimal` columns instead of strings,
       * and the generated `getDB` reads them back as `Decimal` values from decimal.js and accepts
       * `Decimal` as a query parameter. A decimal field inside an object remains a string.
       * Not available with `contentMapper`. Defaults to `false`.
       */
      decimal?: boolean;
    }
  | {
      /**
       * When `true`, no types file is generated. Import `getDB` from
       * `@tailor-platform/sdk/plugin/kysely-type/db` and let TypeScript derive its types through the content mapper.
       */
      contentMapper: true;
      distPath?: never;
      decimal?: never;
    }
) & {
  pgliteSchemaPath?: string;
  /**
   * When `true`, generated tables map date/datetime fields and top-level time fields to
   * `Temporal.PlainDate`/`Temporal.Instant`/`Temporal.PlainTime` columns instead of
   * their `Date`/`string` defaults, and the generated `getDB` reads them back as those
   * Temporal values. Nested time fields remain strings. Defaults to `false`.
   */
  temporal?: boolean;
};

// Register this plugin's config type under its own id, via the package's
// real public specifier, so callers can resolve it type-safely from a
// `Plugin[]` array (see plugin/get-plugin-config.ts's resolvePluginConfig)
// without importing KyselyTypePluginOptions, which stays unexported.
declare module "@tailor-platform/sdk/plugin" {
  interface PluginConfigRegistry {
    "@tailor-platform/kysely-type": KyselyTypePluginOptions;
  }
}

/**
 * Conventional output path `kyselyTypePlugin` once assumed when `distPath` was not configured; the SDK no longer uses it.
 * @deprecated since 2.41.0 — set `contentMapper: true` in place of `distPath` and import `getDB` from `@tailor-platform/sdk/plugin/kysely-type/db`. codemod: none (callers can only stop using it)
 */
export const DEFAULT_KYSELY_TYPES_DIST_PATH = "./generated/tailordb.ts";

/**
 * Plugin that generates Kysely type definitions for TailorDB tables.
 * @param options - Plugin options
 * @param options.distPath - Output file path for generated types; set either this or `contentMapper`, not both
 * @param options.contentMapper - **Beta:** When `true`, no types file is generated and you import `getDB` from `@tailor-platform/sdk/plugin/kysely-type/db` instead; set either this or `distPath`, not both
 * @param options.pgliteSchemaPath - Output file path for the PGlite `CREATE TABLE` script module; omit to skip it
 * @param options.temporal - When `true`, generated tables map date/datetime fields and
 * top-level time fields to their `Temporal.PlainDate`/`Temporal.Instant`/
 * `Temporal.PlainTime` counterparts instead of `Date`/`string`. Nested time fields
 * remain strings. Defaults to `false`.
 * @param options.decimal - When `true`, generated tables map decimal fields to `Decimal`
 * columns instead of strings. A decimal field inside an object remains a string. Not available
 * with `contentMapper`. Defaults to `false`.
 * @returns Plugin instance with onTailorDBReady hook
 */
export function kyselyTypePlugin(
  options: KyselyTypePluginOptions,
): Plugin<unknown, KyselyTypePluginOptions> {
  const { distPath, contentMapper, decimal } = options as {
    distPath?: string;
    contentMapper?: boolean;
    decimal?: boolean;
  };
  if (distPath !== undefined && contentMapper !== undefined) {
    throw new Error("kyselyTypePlugin accepts either distPath or contentMapper: true, not both.");
  }
  if (distPath === "") {
    throw new Error("kyselyTypePlugin distPath must not be empty.");
  }
  if (distPath === undefined && contentMapper !== true) {
    throw new Error("kyselyTypePlugin requires either distPath or contentMapper: true.");
  }
  if (contentMapper === true && decimal !== undefined) {
    throw new Error(
      "kyselyTypePlugin does not support decimal with contentMapper: true; set distPath instead.",
    );
  }
  return {
    id: KyselyGeneratorID,
    description: "Generates Kysely type definitions for TailorDB tables",
    pluginConfig: options,

    async onTailorDBReady(
      ctx: TailorDBReadyContext<KyselyTypePluginOptions>,
    ): Promise<GeneratorResult> {
      const { distPath, pgliteSchemaPath, temporal, decimal } = ctx.pluginConfig;
      const configDir = dirname(ctx.configPath);
      if (
        distPath &&
        pgliteSchemaPath &&
        resolve(configDir, distPath) === resolve(configDir, pgliteSchemaPath)
      ) {
        throw new Error("distPath and pgliteSchemaPath must resolve to different files.");
      }

      const allNamespaceData: KyselyNamespaceMetadata[] = [];

      for (const ns of ctx.tailordb) {
        const typeMetadataList: KyselyTypeMetadata[] = [];

        for (const type of Object.values(ns.tables)) {
          const metadata = await processKyselyType(type, { temporal, decimal });
          typeMetadataList.push(metadata);
        }

        if (typeMetadataList.length === 0) continue;

        allNamespaceData.push({
          namespace: ns.namespace,
          types: typeMetadataList,
        });
      }

      const files: GeneratorResult["files"] = [];
      if (allNamespaceData.length > 0) {
        if (distPath) {
          files.push({
            path: distPath,
            content: generateUnifiedKyselyTypes(allNamespaceData, { temporal, decimal }),
          });
        }
        if (ctx.pluginConfig.pgliteSchemaPath) {
          files.push({
            path: ctx.pluginConfig.pgliteSchemaPath,
            content: generatePGliteSchemaModule(
              ctx.tailordb.filter((ns) => Object.keys(ns.tables).length > 0),
            ),
          });
        }
      }

      return { files };
    },
  };
}
