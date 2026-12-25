import * as path from "pathe";
import { safeRealpath } from "#/cli/services/workflow/start-context";
import type { Plugin } from "rolldown";

/**
 * Create a rolldown plugin that leaves files out of the bundle's sourcemap, so an edit that does
 * not change their code does not change the bundle.
 * @param files - Paths of the files to leave out
 * @returns Rolldown plugin
 */
export function createUnmappedSourcesPlugin(files: readonly string[]) {
  const unmapped = new Set(files.map((file) => path.normalize(safeRealpath(file))));
  return {
    name: "tailor-unmapped-sources",
    transform(code: string, id: string) {
      if (!unmapped.has(path.normalize(id))) return null;
      return { code, map: { version: 3, sources: [], names: [], mappings: "" } };
    },
  } satisfies Plugin;
}
