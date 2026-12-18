import * as fs from "node:fs";
import {
  type Cache,
  createFilesMatcher,
  parseTsconfig,
  type TsConfigJsonResolved,
} from "get-tsconfig";
import * as path from "pathe";
import { reportTsconfigDependencies } from "#/cli/bundler/tsconfig-paths-plugin";
import { findConfigFile } from "#/cli/config/config-path";
import { TAILOR_FILE_EXTENSION } from "./tailor-file-extension";

interface ContentMapperEntry {
  package?: unknown;
  extensions?: unknown;
  options?: { exportName?: unknown };
}

interface Project {
  tsconfigPath: string;
  config: TsConfigJsonResolved;
}

const SDK_PACKAGE = "@tailor-platform/sdk";
const TSCONFIG = "tsconfig.json";

function isSdkMapper(entry: unknown): entry is ContentMapperEntry {
  if (typeof entry !== "object" || entry === null) return false;
  const { package: name, extensions } = entry as ContentMapperEntry;
  return (
    name === SDK_PACKAGE && Array.isArray(extensions) && extensions.includes(TAILOR_FILE_EXTENSION)
  );
}

function sdkMapper(config: TsConfigJsonResolved): ContentMapperEntry | undefined {
  const { contentMappers } = config as { contentMappers?: unknown };
  return Array.isArray(contentMappers) ? contentMappers.find(isSdkMapper) : undefined;
}

function includes(tsconfigPath: string, file: string): Project | undefined {
  const config = parseTsconfig(tsconfigPath);
  return createFilesMatcher({ path: tsconfigPath, config })(file)
    ? { tsconfigPath, config }
    : undefined;
}

function referencePaths(tsconfigPath: string): string[] {
  const { references } = parseTsconfig(tsconfigPath);
  if (!Array.isArray(references)) return [];
  return references.flatMap((reference: unknown) => {
    if (
      typeof reference !== "object" ||
      reference === null ||
      !("path" in reference) ||
      typeof reference.path !== "string"
    )
      return [];
    const target = path.resolve(path.dirname(tsconfigPath), reference.path);
    return target.endsWith(".json") ? target : path.join(target, TSCONFIG);
  });
}

interface MapperReference {
  tsconfigPath: string;
  exportName?: unknown;
}

/**
 * Find direct project references, including those that may opt in on a later edit.
 * @param tsconfigPath - The open project's tsconfig
 * @param watch - Track tsconfig dependencies, including inherited mapper options
 * @returns Referenced tsconfigs that declare an export name
 */
export function contentMapperReferences(
  tsconfigPath: string,
  watch: (file: string) => void,
): MapperReference[] {
  let paths: string[];
  try {
    paths = referencePaths(tsconfigPath);
  } catch {
    // TypeScript already reports a missing or unreadable project configuration.
    return [];
  }
  const cache: Cache<string> = new Map();
  const references: MapperReference[] = [];
  for (const referenced of new Set(paths)) {
    watch(referenced);
    try {
      const exportName = sdkMapper(parseTsconfig(referenced, cache))?.options?.exportName;
      if (exportName !== undefined) references.push({ tsconfigPath: referenced, exportName });
    } catch {
      // TypeScript reports unreadable references. Keep watching for a fix.
      continue;
    }
  }
  reportTsconfigDependencies(cache, watch);
  return references;
}

function referencedProject(tsconfigPath: string, file: string): Project | undefined {
  for (const referenced of referencePaths(tsconfigPath)) {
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
    if (!sdkMapper(project.config)) return false;
    const found = findConfigFile(path.dirname(project.tsconfigPath));
    return found !== undefined && path.resolve(found) === file;
  } catch {
    return false;
  }
}
