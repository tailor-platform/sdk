import * as path from "pathe";
import { captureWarnings, reportWarning, type ReportedWarning } from "#/cli/errors/warnings";
import { logger, styles } from "#/cli/ui/logger";
import { createDepCollectorPlugin } from "./dep-collector-plugin";
import { hashContent, hashFile, hashFiles } from "./hasher";
import type { PackageRuntimeGlobals } from "#/cli/bundler/forbidden-runtime-globals";
import type { ProjectSourcesFilter } from "#/cli/bundler/sourcemap-sources";
import type { TreeshakeOptions } from "#/configure/config/types";
import type { CacheStore } from "./store";
import type { Plugin } from "rolldown";

type BundleKind =
  | "resolver"
  | "executor"
  | "workflow-job"
  | "auth-hook"
  | "http-adapter-input"
  | "http-adapter-output";

type BundleCacheRestoreParams = {
  kind: BundleKind;
  namespace?: string | undefined;
  name: string;
  /** Optional hash of non-file context (e.g., env variables) to include in cache validation. */
  contextHash?: string | undefined;
};

type BundleCacheSaveParams = {
  kind: BundleKind;
  namespace?: string | undefined;
  name: string;
  sourceFile: string;
  content: string;
  /** Forbidden globals the bundle's installed packages reference, checked again on restore. */
  packageRuntimeGlobals?: PackageRuntimeGlobals | undefined;
  dependencyPaths: string[];
  /** Optional hash of non-file context (e.g., env variables) to include in cache key computation. */
  contextHash?: string | undefined;
  /** The warnings the build reported, reported again when the bundle is restored. */
  warnings?: ReportedWarning[] | undefined;
};

/** A bundle's code and the forbidden globals its installed packages reference. */
type BuiltBundle = {
  code: string;
  packageRuntimeGlobals: PackageRuntimeGlobals;
};

/** A bundle restored from the cache, with the warnings its build reported. */
type RestoredBundle = BuiltBundle & { warnings: ReportedWarning[] };

/**
 * Cache strategy that determines whether a bundled output can be
 * restored from cache or needs rebuilding.
 */
type BundleCache = {
  /** Attempt to restore a cached bundle. Returns it if the cache is valid, undefined otherwise. */
  tryRestore(params: BundleCacheRestoreParams): RestoredBundle | undefined;
  /** Save bundle content and its metadata to the cache. */
  save(params: BundleCacheSaveParams): void;
};

function buildCacheKey(kind: string, name: string, namespace?: string): string {
  return namespace ? `${kind}:${namespace}:${name}` : `${kind}:${name}`;
}

function combineHash(fileHash: string, contextHash?: string): string {
  if (!contextHash) return fileHash;
  return hashContent(fileHash + contextHash);
}

type ComputeBundlerContextHashParams = {
  sourceFile: string;
  extraContext: string;
  tsconfig?: string | undefined;
  inlineSourcemap?: boolean | undefined;
  inlineSourcemapDependencySources?: boolean | string[] | undefined;
  inlineSourcemapProjectSources?: ProjectSourcesFilter | undefined;
  bundleLogLevel?: string | undefined;
  bundleTreeshake?: TreeshakeOptions | undefined;
  prefix?: string | undefined;
};

/**
 * Compute a context hash for cache invalidation across bundlers.
 *
 * Combines the source file path, a caller-supplied extra context string
 * (e.g. serialized workflow start-call bindings, or an HTTP adapter's method
 * list), tsconfig hash, sourcemap mode, whether the sourcemap embeds installed packages'
 * source text, bundle log level, treeshake options,
 * and an optional prefix (e.g., serialized env variables) into a single SHA-256 hash.
 * @param params - Context hash computation parameters
 * @returns SHA-256 hex digest of the combined context
 */
function computeBundlerContextHash(params: ComputeBundlerContextHashParams): string {
  const {
    sourceFile,
    extraContext,
    tsconfig,
    inlineSourcemap,
    inlineSourcemapDependencySources,
    inlineSourcemapProjectSources,
    bundleLogLevel,
    bundleTreeshake,
    prefix,
  } = params;
  const treeshakeEntries = Object.entries(bundleTreeshake ?? {})
    .filter(([, value]) => value !== undefined)
    .toSorted(([a], [b]) => a.localeCompare(b));
  return hashContent(
    (prefix ?? "") +
      path.resolve(sourceFile) +
      extraContext +
      (tsconfig ? hashFile(tsconfig) : "") +
      String(inlineSourcemap ?? false) +
      dependencySourcesKey(inlineSourcemapDependencySources) +
      projectSourcesKey(inlineSourcemapProjectSources) +
      (bundleLogLevel ?? "") +
      (treeshakeEntries.length > 0 ? JSON.stringify(treeshakeEntries) : ""),
  );
}

function dependencySourcesKey(value: boolean | string[] | undefined): string {
  if (Array.isArray(value)) {
    return value.length === 0 ? "false" : JSON.stringify([...new Set(value)].toSorted());
  }
  return String(value ?? false);
}

function projectSourcesKey(value: ProjectSourcesFilter | undefined): string {
  if (!value?.include && !value?.exclude) return "";
  return JSON.stringify([value.root ?? null, value.include ?? null, value.exclude ?? null]);
}

type WithCacheParams = {
  cache: BundleCache | undefined;
  kind: BundleKind;
  namespace?: string | undefined;
  name: string;
  sourceFile: string;
  contextHash: string | undefined;
  /**
   * Builds the bundle. A warning it reports is reported again each time the bundle is restored, so
   * report it with a `onceKey` that names the fact it is about.
   */
  build: (plugins: Plugin[], trackDependency: (filePath: string) => void) => Promise<BuiltBundle>;
};

/**
 * Run a build with optional cache restore/save around it.
 * When caching is active, attempts to restore from cache first,
 * and saves the build result (with collected dependencies) on a cache miss.
 * @param params - Cache and build parameters
 * @returns The built or restored bundle
 */
async function withCache(params: WithCacheParams): Promise<BuiltBundle> {
  const { cache, kind, namespace, name, sourceFile, contextHash, build } = params;

  if (!cache) {
    return await build([], () => {});
  }

  const restored = cache.tryRestore({ kind, namespace, name, contextHash });
  if (restored !== undefined) {
    logger.debug(`  ${styles.dim("cached")}: ${name}`);
    const { warnings, ...bundle } = restored;
    for (const { warning, onceKey } of warnings) reportWarning(warning, { onceKey });
    return bundle;
  }

  // Files a build reads without rolldown loading them as modules — tsconfigs
  // consulted for path aliases — still have to invalidate the entry.
  const extraDependencies = new Set<string>();
  const { plugin, getResult } = createDepCollectorPlugin();
  const { value: built, reported } = await captureWarnings(() =>
    build([plugin], (filePath) => extraDependencies.add(filePath)),
  );

  cache.save({
    kind,
    namespace,
    name,
    sourceFile,
    content: built.code,
    packageRuntimeGlobals: built.packageRuntimeGlobals,
    dependencyPaths: [...getResult(), ...extraDependencies],
    contextHash,
    warnings: reported,
  });

  return built;
}

/**
 * Create a bundle cache backed by the given store.
 * @param store - The cache store for persistence
 * @returns A BundleCache instance
 */
function createBundleCache(store: CacheStore): BundleCache {
  function tryRestore(params: BundleCacheRestoreParams): RestoredBundle | undefined {
    const cacheKey = buildCacheKey(params.kind, params.name, params.namespace);
    const entry = store.getEntry(cacheKey);

    if (!entry) {
      return undefined;
    }

    // Recompute hash of all stored dependency paths. A path that has appeared or
    // disappeared since the entry was saved changes the hash, so it lands on the
    // mismatch below rather than needing its own branch.
    let currentHash: string;
    try {
      currentHash = combineHash(hashFiles(entry.dependencyPaths), params.contextHash);
    } catch {
      return undefined;
    }

    if (currentHash !== entry.inputHash) {
      return undefined;
    }

    const content = store.restoreBundleContent(cacheKey);
    const output = entry.outputFiles.find((file) => file.outputPath === cacheKey);
    if (content === undefined || !output || hashContent(content) !== output.contentHash) {
      return undefined;
    }
    return {
      code: content,
      packageRuntimeGlobals: entry.packageRuntimeGlobals ?? {},
      warnings: entry.warnings ?? [],
    };
  }

  function save(params: BundleCacheSaveParams): void {
    const {
      kind,
      namespace,
      name,
      sourceFile,
      content,
      packageRuntimeGlobals,
      dependencyPaths,
      contextHash,
      warnings,
    } = params;
    const cacheKey = buildCacheKey(kind, name, namespace);
    // Always include sourceFile in dependency paths so that changes to the
    // source file itself are detected even when dep-collector only finds
    // node_modules imports (which are filtered out).
    const allDeps = dependencyPaths.includes(sourceFile)
      ? dependencyPaths
      : [sourceFile, ...dependencyPaths];

    // Mirror tryRestore()'s tolerance: a non-ENOENT read error (e.g. EISDIR)
    // should give up on caching this entry rather than fail the build.
    let inputHash: string;
    try {
      inputHash = combineHash(hashFiles(allDeps), contextHash);
    } catch {
      return;
    }

    const contentHash = hashContent(content);

    store.storeBundleContent(cacheKey, content);

    store.setEntry(cacheKey, {
      kind: "bundle",
      inputHash,
      dependencyPaths: allDeps,
      outputFiles: [{ outputPath: cacheKey, contentHash }],
      ...(packageRuntimeGlobals && Object.keys(packageRuntimeGlobals).length > 0
        ? { packageRuntimeGlobals }
        : {}),
      ...(warnings && warnings.length > 0 ? { warnings } : {}),
      createdAt: new Date().toISOString(),
    });
  }

  return { tryRestore, save };
}

export { computeBundlerContextHash, createBundleCache, withCache };
export type { BundleCache };
