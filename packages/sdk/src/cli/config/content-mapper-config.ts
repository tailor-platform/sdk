import * as fs from "node:fs";
import { createFilesMatcher, parseTsconfig, type TsConfigJsonResolved } from "get-tsconfig";
import * as path from "pathe";
import { findConfigFile } from "#/cli/config/config-path";
import { TAILOR_FILE_EXTENSION } from "./tailor-file-extension";

interface ContentMapperEntry {
  package?: unknown;
  extensions?: unknown;
}

interface Project {
  tsconfigPath: string;
  config: TsConfigJsonResolved;
}

const SDK_PACKAGE = "@tailor-platform/sdk";
const TSCONFIG = "tsconfig.json";

function isSdkMapper(entry: unknown): boolean {
  if (typeof entry !== "object" || entry === null) return false;
  const { package: name, extensions } = entry as ContentMapperEntry;
  if (name !== SDK_PACKAGE) return false;
  // TypeScript falls back to the extensions in the SDK's package.json only when the key is absent.
  if (extensions === undefined) return true;
  return Array.isArray(extensions) && extensions.includes(TAILOR_FILE_EXTENSION);
}

function includes(tsconfigPath: string, file: string): Project | undefined {
  const config = parseTsconfig(tsconfigPath);
  return createFilesMatcher({ path: tsconfigPath, config })(file)
    ? { tsconfigPath, config }
    : undefined;
}

function referencedProject(tsconfigPath: string, file: string): Project | undefined {
  for (const { path: reference } of parseTsconfig(tsconfigPath).references ?? []) {
    const target = path.resolve(path.dirname(tsconfigPath), reference);
    const referenced = target.endsWith(".json") ? target : path.join(target, TSCONFIG);
    try {
      const project = includes(referenced, file);
      if (project) return project;
    } catch {
      continue;
    }
  }
  return undefined;
}

function projectFor(file: string): Project | undefined {
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    const tsconfigPath = path.join(dir, TSCONFIG);
    if (fs.existsSync(tsconfigPath)) {
      const project = includes(tsconfigPath, file) ?? referencedProject(tsconfigPath, file);
      if (project) return project;
    }
    if (path.dirname(dir) === dir) return undefined;
  }
}

/**
 * Tell whether the content mapper types a config file's project, so the
 * `tailor.d.ts` for it is not needed. The project is the one TypeScript's
 * language server picks: the nearest tsconfig.json that includes the file, or
 * that references a project which does, with `extends` resolved. The mapper
 * then looks for `tailor.config.ts` upward from that tsconfig's directory, so
 * this is true only when that search finds this very file.
 * @param configPath - Path of `tailor.config.ts`
 * @returns true when the mapper is enabled and resolves this config; false when it is not, resolves another file, or the tsconfig cannot be read
 */
export function isContentMapperEnabled(configPath: string): boolean {
  try {
    const file = path.resolve(configPath);
    const project = projectFor(file);
    if (!project) return false;
    const { contentMappers } = project.config as { contentMappers?: unknown };
    if (!Array.isArray(contentMappers) || !contentMappers.some(isSdkMapper)) return false;
    const found = findConfigFile(path.dirname(project.tsconfigPath));
    return found !== undefined && path.resolve(found) === file;
  } catch {
    return false;
  }
}
