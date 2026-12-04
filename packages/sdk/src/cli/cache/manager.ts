import { findUpSync } from "find-up-simple";
import * as path from "pathe";
import { getDistDir } from "#/cli/shared/dist-dir";
import { logger } from "#/cli/shared/logger";
import { readPackageJson } from "#/cli/shared/package-json";
import { createBundleCache, type BundleCache } from "./bundle-cache";
import { hashFile } from "./hasher";
import { createCacheStore } from "./store";

/**
 * Options for creating a CacheManager.
 */
type CacheManagerOptions = {
  /** Whether caching is enabled. Defaults to true. */
  enabled?: boolean | undefined;
  /** Directory where cache artifacts are stored. Defaults to `<distDir>/cache`. */
  cacheDir?: string | undefined;
  /** Current SDK version for cache invalidation on upgrade. */
  sdkVersion: string;
  /** Hash of the lockfile for cache invalidation on dependency changes. */
  lockfileHash?: string | undefined;
};

/**
 * Top-level facade that orchestrates cache operations.
 */
type CacheManager = {
  readonly enabled: boolean;
  readonly bundleCache: BundleCache;
  /** Persist the cache manifest to disk. */
  finalize(): void;
};

const LOCKFILES = ["pnpm-lock.yaml", "package-lock.json", "yarn.lock", "bun.lock"];

/**
 * Hash the lockfile the project's dependencies are pinned by, so a bundle cache is shared by
 * every command that bundles the project and invalidated when its dependencies change.
 * @param configDir - Directory of the config file; the lockfile is searched upward from it
 * @returns Hash of the first lockfile found, or undefined when there is none
 */
function lockfileHashFor(configDir: string): string | undefined {
  for (const name of LOCKFILES) {
    const found = findUpSync(name, { cwd: configDir });
    if (found !== undefined) return hashFile(found);
  }
  return undefined;
}

/**
 * Create a CacheManager that orchestrates cache operations.
 * @param options - Configuration for the cache manager
 * @returns A CacheManager instance
 */
function createCacheManager(options: CacheManagerOptions): CacheManager {
  const enabled = options.enabled ?? true;

  if (!enabled) {
    return {
      enabled: false,
      bundleCache: {
        tryRestore() {
          return undefined;
        },
        save() {
          // no-op
        },
      },
      finalize() {
        // no-op
      },
    };
  }

  const cacheDir = options.cacheDir ?? path.resolve(getDistDir(), "cache");

  const store = createCacheStore({ cacheDir });

  // Load existing manifest and check SDK version / lockfile hash for cache invalidation
  const existingManifest = store.loadManifest();
  if (existingManifest) {
    if (existingManifest.sdkVersion !== options.sdkVersion) {
      logger.debug(
        `Cache invalidated: SDK version changed from ${existingManifest.sdkVersion} to ${options.sdkVersion}`,
      );
      store.clean();
    } else if (existingManifest.lockfileHash !== options.lockfileHash) {
      logger.debug("Cache invalidated: lockfile changed");
      store.clean();
    }
  }

  const bundleCache = createBundleCache(store);

  return {
    enabled: true,
    bundleCache,
    finalize() {
      const currentManifest = store.getCurrentManifest() ?? {
        version: 1 as const,
        sdkVersion: options.sdkVersion,
        lockfileHash: options.lockfileHash,
        entries: {},
      };
      const latestManifest = store.loadManifest();
      const manifest =
        latestManifest?.sdkVersion === options.sdkVersion &&
        latestManifest.lockfileHash === options.lockfileHash
          ? {
              ...latestManifest,
              entries: {
                ...latestManifest.entries,
                ...currentManifest.entries,
              },
            }
          : currentManifest;
      manifest.sdkVersion = options.sdkVersion;
      manifest.lockfileHash = options.lockfileHash;
      store.saveManifest(manifest);
    },
  };
}

/**
 * Options for creating the CacheManager of a project's bundles.
 */
type ProjectCacheManagerOptions = {
  /** Directory of the config file; the lockfile is searched upward from it. */
  configDir: string;
  /** Whether caching is enabled. Defaults to true. */
  enabled?: boolean | undefined;
  /** Directory where cache artifacts are stored. Defaults to `<distDir>/cache`. */
  cacheDir?: string | undefined;
};

/**
 * Create the CacheManager that every command bundling a project uses, so they share one cache
 * and invalidate it on the same SDK version and lockfile changes.
 * @param options - Where the project's config lives and how the cache is stored
 * @returns A CacheManager instance
 */
async function createProjectCacheManager(
  options: ProjectCacheManagerOptions,
): Promise<CacheManager> {
  return createCacheManager({
    enabled: options.enabled,
    cacheDir: options.cacheDir,
    sdkVersion: (await readPackageJson()).version ?? "unknown",
    lockfileHash: lockfileHashFor(options.configDir),
  });
}

export { createCacheManager, createProjectCacheManager, lockfileHashFor };
