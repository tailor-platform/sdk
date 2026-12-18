import { type Cache, createPathsMatcher, getTsconfig } from "get-tsconfig";
import * as path from "pathe";
import type * as rolldown from "rolldown";

// A bundler hands rolldown a single tsconfig, so its normal resolution applies
// one `paths` table to every module in the graph. When that resolution misses an
// import from another TypeScript project, this plugin retries it against the
// importing file's nearest tsconfig, matching the runtime hook's lookup.
//
// Strictly a last resort. rolldown's `order: "post"` only orders this hook
// against other plugins — it still runs ahead of the builtin resolver, and a
// non-null return wins outright. So the handler asks rolldown to resolve the
// specifier first and bails out when that succeeds, which keeps a real
// node_modules package ahead of a `"*"` catch-all alias.

type ResolutionContext = {
  matcher: (specifier: string) => string[];
};

/**
 * The lookup cache {@link createTsconfigPathsPlugin} maintains internally by
 * default. Share one instance across every bundle in a CLI run (via the
 * `cache` option) so bundling many items — hundreds of resolvers, say — reads
 * and parses each ancestor tsconfig once instead of once per item.
 *
 * `get-tsconfig`'s `Cache` is a plain `Map`; concurrent bundles racing to
 * populate the same key recompute the same deterministic value and simply
 * overwrite each other, so sharing it across `withBundleConcurrency` workers
 * is safe.
 */
export interface TsconfigLookupCache {
  tsconfigCache: Cache;
  contextCache: Map<string, ResolutionContext | null>;
}

/**
 * Create a {@link TsconfigLookupCache} to share across every bundle in a CLI run.
 * @returns A fresh, empty lookup cache
 */
export function createTsconfigLookupCache(): TsconfigLookupCache {
  return { tsconfigCache: new Map(), contextCache: new Map() };
}

export interface TsconfigPathsPluginOptions {
  /**
   * Source file a bundler's virtual entry was built from. A virtual entry has no
   * directory of its own to resolve against, so an entry that inlines the user's
   * own import statements must name the file they came from.
   */
  virtualEntrySourceFile?: string | undefined;
  /**
   * Called with each file path the tsconfig lookup depends on, including config
   * candidates that do not exist yet and package metadata used to resolve an
   * `extends` target. A cached bundler must treat these as inputs: tsconfigs are
   * never loaded as modules, so nothing else notices when an ancestor's `paths`
   * table changes or a nearer tsconfig.json appears.
   */
  onTsconfigRead?: ((tsconfigPath: string) => void) | undefined;
  /**
   * Lookup cache to share across multiple bundles in one CLI run. Defaults to
   * a fresh cache scoped to this plugin instance when omitted.
   */
  cache?: TsconfigLookupCache | undefined;
}

/**
 * Create the rolldown plugin that falls back to tsconfig `paths` aliases from
 * the importing file's own nearest tsconfig.
 * @param options - Resolution context for bundlers whose entry inlines user code
 * @returns Rolldown plugin to add to a bundler's plugin list
 */
export function createTsconfigPathsPlugin(
  options: TsconfigPathsPluginOptions = {},
): rolldown.Plugin {
  const { tsconfigCache, contextCache } = options.cache ?? createTsconfigLookupCache();

  return {
    name: "tailor-tsconfig-paths",
    resolveId: {
      order: "post",
      async handler(source, importer) {
        if (!importer) return null;
        if (source.startsWith(".") || source.startsWith("/") || source.startsWith("\0")) {
          return null;
        }

        const resolutionBasis = importer.startsWith("\0")
          ? options.virtualEntrySourceFile
          : importer;
        if (!resolutionBasis) return null;

        // Deliberately ahead of the resolvability check below: the lookup reports
        // the tsconfigs this import depends on, and a caching bundler needs them
        // even when the import resolves without any alias today. Editing those
        // tsconfigs later can change the outcome.
        const resolution = getResolutionContext(
          path.dirname(resolutionBasis),
          tsconfigCache,
          contextCache,
          options.onTsconfigRead,
        );
        if (!resolution) return null;

        const candidates = resolution.matcher(source);
        if (candidates.length === 0) return null;

        const alreadyResolvable = await this.resolve(source, importer, { skipSelf: true });
        if (alreadyResolvable) return null;

        // Each mapped candidate goes back through rolldown as an absolute
        // specifier, so extension substitution, directory index files and
        // `package.json` `main`/`exports` all behave exactly as they do for a
        // relative import. Probing the filesystem here instead would have to
        // restate those rules and would drift from them.
        for (const candidate of candidates) {
          const resolved = await this.resolve(candidate, importer, { skipSelf: true });
          if (resolved) return resolved;
        }
        return null;
      },
    },
  };
}

/**
 * Expand `specifier` into the file paths the nearest tsconfig's `paths` table
 * maps it to, looking the tsconfig up the same way {@link createTsconfigPathsPlugin} does.
 * @param specifier - Import specifier to expand
 * @param importerDirectory - Directory of the importing file
 * @param cache - Lookup cache to reuse across calls
 * @returns Candidate paths in `paths` order; empty when no alias matches
 */
export function matchTsconfigPaths(
  specifier: string,
  importerDirectory: string,
  cache: TsconfigLookupCache,
): string[] {
  const resolution = getResolutionContext(
    importerDirectory,
    cache.tsconfigCache,
    cache.contextCache,
  );
  return resolution?.matcher(specifier) ?? [];
}

function getResolutionContext(
  startDir: string,
  tsconfigCache: Cache,
  contextCache: Map<string, ResolutionContext | null>,
  onTsconfigRead?: (tsconfigPath: string) => void,
): ResolutionContext | null {
  const cached = contextCache.get(startDir);
  if (cached !== undefined) {
    // A shared cache (see TsconfigLookupCache) may have resolved this exact
    // startDir already for a different bundle; that bundle's own dependency
    // list must not become this caller's, so still report every tsconfig
    // reachable from tsconfigCache — a superset is safe (extra invalidation
    // at worst), missing one is not (a stale bundle never rebuilds).
    reportTsconfigDependencies(tsconfigCache, onTsconfigRead);
    return cached;
  }

  const tsconfig = getTsconfig(startDir, "tsconfig.json", tsconfigCache);
  reportTsconfigDependencies(tsconfigCache, onTsconfigRead);
  const paths = tsconfig?.config.compilerOptions?.paths;
  const matcher = paths && Object.keys(paths).length > 0 ? createPathsMatcher(tsconfig) : null;
  const resolution = matcher ? { matcher } : null;

  contextCache.set(startDir, resolution);
  return resolution;
}

/**
 * Report files probed while resolving tsconfigs, including extended configs.
 * @param cache - Cache populated by get-tsconfig
 * @param onTsconfigRead - Receives each dependency path
 */
export function reportTsconfigDependencies(
  cache: Cache,
  onTsconfigRead?: (tsconfigPath: string) => void,
): void {
  if (!onTsconfigRead) return;

  const directories = new Set<string>();
  const dependencies = new Set<string>();
  for (const [key, value] of cache) {
    const dependencyPath = dependencyPathFromCacheKey(key);
    if (!dependencyPath) continue;
    if (key.startsWith("statSync:") && isDirectoryStat(value)) {
      directories.add(dependencyPath);
    } else {
      dependencies.add(dependencyPath);
    }
  }
  for (const dependencyPath of dependencies) {
    if (!directories.has(dependencyPath)) onTsconfigRead(dependencyPath);
  }
}

function dependencyPathFromCacheKey(key: string): string | undefined {
  const readFilePrefix = "readFileSync:";
  const readFileSuffix = ":utf8";
  if (key.startsWith(readFilePrefix) && key.endsWith(readFileSuffix)) {
    return key.slice(readFilePrefix.length, -readFileSuffix.length);
  }
  for (const prefix of ["existsSync:", "statSync:"]) {
    if (key.startsWith(prefix)) return key.slice(prefix.length);
  }
  return undefined;
}

function isDirectoryStat(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    "isDirectory" in value &&
    typeof value.isDirectory === "function" &&
    value.isDirectory()
  );
}
