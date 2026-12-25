import { namesSharedAcrossNamespaces } from "#/utils/tailordb-type-names";
import { generateUnifiedEnumConstants } from "./generate-enum-constants";
import { processEnumType } from "./process-enum-type";
import type { Plugin, GeneratorResult, TailorDBReadyContext } from "#/plugin/types";
import type { EnumDefinition } from "./types";

/** Unique identifier for the enum constants generator plugin. */
export const EnumConstantsGeneratorID = "@tailor-platform/enum-constants";

type EnumConstantsPluginOptions = {
  distPath: string;
};

declare module "@tailor-platform/sdk/plugin" {
  interface PluginConfigRegistry {
    "@tailor-platform/enum-constants": EnumConstantsPluginOptions;
  }
}

/**
 * Plugin that generates enum constants from TailorDB table definitions.
 * @param options - Plugin options
 * @param options.distPath - Output file path for generated constants
 * @returns Plugin instance with onTailorDBReady hook
 */
export function enumConstantsPlugin(
  options: EnumConstantsPluginOptions,
): Plugin<unknown, EnumConstantsPluginOptions> {
  return {
    id: EnumConstantsGeneratorID,
    description: "Generates enum constants from TailorDB table definitions",
    pluginConfig: options,

    async onTailorDBReady(
      ctx: TailorDBReadyContext<EnumConstantsPluginOptions>,
    ): Promise<GeneratorResult> {
      const allEnums: EnumDefinition[] = [];

      const sharedTypeNames = namesSharedAcrossNamespaces(
        ctx.tailordb.map((ns) => Object.keys(ns.tables)),
      );
      for (const ns of ctx.tailordb) {
        for (const type of Object.values(ns.tables)) {
          const metadata = await processEnumType(
            type,
            sharedTypeNames.has(type.name) ? ns.namespace : undefined,
          );
          allEnums.push(...metadata.enums);
        }
      }

      const files: GeneratorResult["files"] = [];
      if (allEnums.length > 0) {
        const content = generateUnifiedEnumConstants(allEnums);
        files.push({
          path: ctx.pluginConfig.distPath,
          content,
        });
      }

      return { files };
    },
  };
}
