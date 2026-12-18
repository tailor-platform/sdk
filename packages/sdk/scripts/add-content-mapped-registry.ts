import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CONTENT_MAPPER_FILE_NAME,
  KYSELY_FILE_NAME,
  REGISTRY_FILE_NAME,
} from "../src/cli/config/tailor-file-extension";

const REGISTRY_NOTE = [
  "// TypeScript does not read this file. The content mapper in @tailor-platform/sdk derives",
  "// the declarations tailor.d.ts used to hold (Env, Attributes, MachineUserName, ...) from",
  "// tailor.config.ts, so they stay current without running `tailor generate`.",
  '// Enable it in tsconfig.json: "contentMappers": [{ "package": "@tailor-platform/sdk", "extensions": [".tailor"] }]',
  "",
].join("\n");

const DB_NOTE = [
  "// TypeScript does not read this file. The content mapper in @tailor-platform/sdk derives",
  "// the Kysely types (getDB and friends) from the TailorDB definitions and the kyselyTypePlugin",
  "// in tailor.config.ts, so they stay current without running `tailor generate`.",
  '// Enable it in tsconfig.json: "contentMappers": [{ "package": "@tailor-platform/sdk", "extensions": [".tailor"] }]',
  "",
].join("\n");

/**
 * Ship the `.tailor` files the content mapper types, and make the entry types import the registry one.
 * @param distDir - Build output directory of the package
 */
export function addContentMappedRegistry(distDir: string): void {
  addMarker(join(distDir, "configure"), REGISTRY_FILE_NAME, REGISTRY_NOTE);
  addMarker(
    join(distDir, "content-mapper"),
    CONTENT_MAPPER_FILE_NAME,
    "// The SDK content mapper supplies the types named by exportName in tsconfig.json.\n",
  );
  const kyselyTypeDir = join(distDir, "plugin", "builtin", "kysely-type");
  mkdirSync(kyselyTypeDir, { recursive: true });
  writeFileSync(join(kyselyTypeDir, KYSELY_FILE_NAME), DB_NOTE);
}

function addMarker(dir: string, name: string, note: string): void {
  const entryTypes = join(dir, "index.d.mts");
  const source = readFileSync(entryTypes, "utf8");
  const markerImport = `// @ts-ignore\nimport "./${name}";\n`;
  writeFileSync(join(dir, name), note);
  if (!source.startsWith(markerImport)) writeFileSync(entryTypes, markerImport + source);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  addContentMappedRegistry(join(import.meta.dirname, "..", "dist"));
}
