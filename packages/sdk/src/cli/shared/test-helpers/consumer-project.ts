import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { pathToFileURL } from "node:url";
import * as path from "pathe";

/**
 * Links this SDK package into `<dir>/node_modules/@tailor-platform/sdk`, so
 * files in `dir` import the built SDK as a consumer project does.
 * @param dir - Project directory
 */
export function linkSdk(dir: string): void {
  const scopeDir = path.join(dir, "node_modules/@tailor-platform");
  fs.mkdirSync(scopeDir, { recursive: true });
  fs.symlinkSync(
    path.resolve(import.meta.dirname, "../../../.."),
    path.join(scopeDir, "sdk"),
    "dir",
  );
}

interface ImportBundleMainOptions {
  /** Directory to write the bundle to; its imports resolve from there */
  dir: string;
  /** Bundled code exporting `main` */
  code: string;
}

/**
 * Writes bundled code to a new `.mjs` file and imports its `main`. Each call
 * writes a new file, so loading different code never returns an earlier
 * module from the ESM cache.
 * @param options - Where to write the bundle and its code
 * @returns The bundle's `main` export
 */
export async function importBundleMain(
  options: ImportBundleMainOptions,
): Promise<(args: unknown) => Promise<unknown>> {
  const file = path.join(options.dir, `bundle-${randomUUID()}.mjs`);
  fs.writeFileSync(file, options.code);
  const { main } = await import(pathToFileURL(file).href);
  return main;
}
