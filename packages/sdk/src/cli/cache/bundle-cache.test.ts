import * as fs from "node:fs";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { aroundEach, describe, expect, test, vi } from "vitest";
import { collectWarnings, reportWarning, resetPrintedWarnings } from "#/cli/errors/warnings";
import { logger } from "#/cli/ui/logger";
import {
  type BundleCache,
  computeBundlerContextHash,
  createBundleCache,
  withCache,
} from "./bundle-cache";
import { createCacheManager } from "./manager";
import { createCacheStore } from "./store";

let tmpDir: string;
let cacheDir: string;

aroundEach(async (runTest) => {
  using tmp = tempDir("bundle-cache-test-");
  tmpDir = tmp.dir;
  cacheDir = path.join(tmpDir, "cache");
  await runTest();
});

const builtBundle = (code: string) => ({ code, packageRuntimeGlobals: {} });

function writeFile(name: string, content: string): string {
  const filePath = path.join(tmpDir, name);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
  return filePath;
}

describe("createBundleCache", () => {
  describe("tryRestore", () => {
    test("returns undefined when no cache entry exists", () => {
      const cache = createBundleCache(createCacheStore({ cacheDir }));

      const result = cache.tryRestore({ kind: "resolver", name: "myResolver" });

      expect(result).toBeUndefined();
    });

    test("returns undefined when input hash does not match (dependency changed)", () => {
      const cache = createBundleCache(createCacheStore({ cacheDir }));
      const sourceFile = writeFile("src/resolver.ts", "export default {}");
      const depFile = writeFile("src/utils.ts", "export const x = 1;");
      cache.save({
        kind: "resolver",
        name: "myResolver",
        sourceFile,
        content: "bundled output",
        dependencyPaths: [sourceFile, depFile],
      });

      fs.writeFileSync(depFile, "export const x = 2;");
      const result = cache.tryRestore({ kind: "resolver", name: "myResolver" });

      expect(result).toBeUndefined();
    });

    test("returns content string when cache is valid", () => {
      const cache = createBundleCache(createCacheStore({ cacheDir }));
      const sourceFile = writeFile("src/resolver.ts", "export default {}");
      const depFile = writeFile("src/utils.ts", "export const x = 1;");
      cache.save({
        kind: "resolver",
        name: "myResolver",
        sourceFile,
        content: "bundled output",
        dependencyPaths: [sourceFile, depFile],
      });

      const result = cache.tryRestore({ kind: "resolver", name: "myResolver" });

      expect(result?.code).toBe("bundled output");
    });

    test("returns undefined when cached bundle file is missing", () => {
      const cache = createBundleCache(createCacheStore({ cacheDir }));
      const sourceFile = writeFile("src/resolver.ts", "export default {}");
      cache.save({
        kind: "resolver",
        name: "myResolver",
        sourceFile,
        content: "bundled output",
        dependencyPaths: [sourceFile],
      });

      fs.rmSync(path.join(cacheDir, "bundles"), { recursive: true, force: true });
      const result = cache.tryRestore({ kind: "resolver", name: "myResolver" });

      expect(result).toBeUndefined();
    });

    test("returns undefined when cached bundle content does not match its metadata", () => {
      const store = createCacheStore({ cacheDir });
      const cache = createBundleCache(store);
      const sourceFile = writeFile("src/resolver.ts", "export default {}");
      cache.save({
        kind: "resolver",
        name: "myResolver",
        sourceFile,
        content: "expected bundle",
        dependencyPaths: [sourceFile],
      });

      store.storeBundleContent("resolver:myResolver", "another config's bundle");

      expect(cache.tryRestore({ kind: "resolver", name: "myResolver" })).toBeUndefined();
    });

    test("returns undefined when a dependency file no longer exists", () => {
      const cache = createBundleCache(createCacheStore({ cacheDir }));
      const sourceFile = writeFile("src/resolver.ts", "export default {}");
      const depFile = writeFile("src/utils.ts", "export const x = 1;");
      cache.save({
        kind: "resolver",
        name: "myResolver",
        sourceFile,
        content: "bundled output",
        dependencyPaths: [sourceFile, depFile],
      });

      fs.unlinkSync(depFile);
      const result = cache.tryRestore({ kind: "resolver", name: "myResolver" });

      expect(result).toBeUndefined();
    });

    test("returns undefined when contextHash changes", () => {
      const cache = createBundleCache(createCacheStore({ cacheDir }));
      const sourceFile = writeFile("src/workflow.ts", "export default {}");
      cache.save({
        kind: "workflow-job",
        name: "myJob",
        sourceFile,
        content: "bundled output",
        dependencyPaths: [sourceFile],
        contextHash: "env-hash-a",
      });

      const result = cache.tryRestore({
        kind: "workflow-job",
        name: "myJob",
        contextHash: "env-hash-b",
      });

      expect(result).toBeUndefined();
    });

    test("returns undefined when contextHash is added after save without one", () => {
      const cache = createBundleCache(createCacheStore({ cacheDir }));
      const sourceFile = writeFile("src/workflow.ts", "export default {}");
      cache.save({
        kind: "workflow-job",
        name: "myJob",
        sourceFile,
        content: "bundled output",
        dependencyPaths: [sourceFile],
      });

      const result = cache.tryRestore({
        kind: "workflow-job",
        name: "myJob",
        contextHash: "env-hash-a",
      });

      expect(result).toBeUndefined();
    });

    test("returns content when contextHash matches", () => {
      const cache = createBundleCache(createCacheStore({ cacheDir }));
      const sourceFile = writeFile("src/workflow.ts", "export default {}");
      cache.save({
        kind: "workflow-job",
        name: "myJob",
        sourceFile,
        content: "bundled output",
        dependencyPaths: [sourceFile],
        contextHash: "env-hash-a",
      });

      const result = cache.tryRestore({
        kind: "workflow-job",
        name: "myJob",
        contextHash: "env-hash-a",
      });

      expect(result?.code).toBe("bundled output");
    });

    test("restores the package runtime globals saved with the bundle", () => {
      const cache = createBundleCache(createCacheStore({ cacheDir }));
      const sourceFile = writeFile("src/resolver.ts", "export default {}");
      cache.save({
        kind: "resolver",
        name: "myResolver",
        sourceFile,
        content: "bundled output",
        packageRuntimeGlobals: { "@ai-sdk/gateway": ["Buffer"] },
        dependencyPaths: [sourceFile],
      });

      const result = cache.tryRestore({ kind: "resolver", name: "myResolver" });

      expect(result?.packageRuntimeGlobals).toEqual({ "@ai-sdk/gateway": ["Buffer"] });
    });
  });

  describe("save", () => {
    test("stores bundle content and creates cache entry", () => {
      const store = createCacheStore({ cacheDir });
      const cache = createBundleCache(store);
      const sourceFile = writeFile("src/executor.ts", "export default {}");
      const depFile = writeFile("src/helper.ts", "export function help() {}");

      cache.save({
        kind: "executor",
        name: "myExecutor",
        sourceFile,
        content: "bundled executor",
        dependencyPaths: [sourceFile, depFile],
      });

      const entry = store.getEntry("executor:myExecutor");
      expect(entry).toBeDefined();
      expect(entry?.kind).toBe("bundle");
      expect(entry?.dependencyPaths).toEqual(expect.arrayContaining([sourceFile, depFile]));
      expect(entry?.inputHash).toMatch(/^[0-9a-f]{64}$/);
      expect(entry?.outputFiles).toHaveLength(1);
      expect(entry?.outputFiles[0]?.contentHash).toMatch(/^[0-9a-f]{64}$/);

      expect(store.restoreBundleContent("executor:myExecutor")).toBe("bundled executor");
    });

    test("updates existing cache entry on re-save", () => {
      const store = createCacheStore({ cacheDir });
      const cache = createBundleCache(store);
      const sourceFile = writeFile("src/workflow.ts", "export default {}");

      cache.save({
        kind: "workflow-job",
        name: "myJob",
        sourceFile,
        content: "bundled v1",
        dependencyPaths: [sourceFile],
      });
      const firstInputHash = store.getEntry("workflow-job:myJob")?.inputHash;
      expect(firstInputHash).toBeDefined();

      fs.writeFileSync(sourceFile, "export default { updated: true }");
      cache.save({
        kind: "workflow-job",
        name: "myJob",
        sourceFile,
        content: "bundled v2",
        dependencyPaths: [sourceFile],
      });

      const secondEntry = store.getEntry("workflow-job:myJob");
      expect(secondEntry).toBeDefined();
      expect(secondEntry?.inputHash).not.toBe(firstInputHash);
    });

    test("skips storing the entry instead of throwing when a dependency path is unreadable", () => {
      const store = createCacheStore({ cacheDir });
      const cache = createBundleCache(store);
      const sourceFile = writeFile("src/resolver.ts", "export default {}");
      const unreadableDir = path.join(tmpDir, "src");

      expect(() =>
        cache.save({
          kind: "resolver",
          name: "myResolver",
          sourceFile,
          content: "bundled output",
          dependencyPaths: [sourceFile, unreadableDir],
        }),
      ).not.toThrow();

      expect(store.getEntry("resolver:myResolver")).toBeUndefined();
    });
  });

  describe("cache key format", () => {
    test("cache key is kind:name", () => {
      const store = createCacheStore({ cacheDir });
      const cache = createBundleCache(store);
      const sourceFile = writeFile("src/resolver.ts", "export default {}");

      cache.save({
        kind: "resolver",
        name: "getUser",
        sourceFile,
        content: "bundled",
        dependencyPaths: [sourceFile],
      });

      expect(store.getEntry("resolver:getUser")).toBeDefined();
      expect(store.getEntry("getUser")).toBeUndefined();
      expect(store.getEntry("resolver")).toBeUndefined();
    });

    test("cache key includes namespace when provided", () => {
      const store = createCacheStore({ cacheDir });
      const cache = createBundleCache(store);
      const firstSourceFile = writeFile("src/first/resolver.ts", "export default {}");
      const secondSourceFile = writeFile("src/second/resolver.ts", "export default {}");

      cache.save({
        kind: "resolver",
        namespace: "first",
        name: "getUser",
        sourceFile: firstSourceFile,
        content: "first bundle",
        dependencyPaths: [firstSourceFile],
      });
      cache.save({
        kind: "resolver",
        namespace: "second",
        name: "getUser",
        sourceFile: secondSourceFile,
        content: "second bundle",
        dependencyPaths: [secondSourceFile],
      });

      expect(store.getEntry("resolver:first:getUser")).toBeDefined();
      expect(store.getEntry("resolver:second:getUser")).toBeDefined();
      expect(
        cache.tryRestore({ kind: "resolver", namespace: "first", name: "getUser" })?.code,
      ).toBe("first bundle");
      expect(
        cache.tryRestore({ kind: "resolver", namespace: "second", name: "getUser" })?.code,
      ).toBe("second bundle");
    });
  });
});

describe("withCache", () => {
  test("calls build directly when cache is undefined", async () => {
    const build = vi.fn(async () => builtBundle("built output"));
    const result = await withCache({
      cache: undefined,
      kind: "resolver",
      name: "myResolver",
      sourceFile: "/tmp/src.ts",
      contextHash: undefined,
      build,
    });

    expect(build).toHaveBeenCalledOnce();
    expect(build).toHaveBeenCalledWith([], expect.any(Function));
    expect(result.code).toBe("built output");
  });

  // tsconfigs consulted for path aliases are never loaded as modules, so only
  // the explicit dependency registration can invalidate the entry.
  test("invalidates the entry when a build-tracked non-module file changes", async () => {
    const cache = createBundleCache(createCacheStore({ cacheDir }));
    const sourceFile = writeFile("src/resolver.ts", "export default {}");
    const ancestorTsconfig = writeFile(
      "tsconfig.json",
      JSON.stringify({ compilerOptions: { paths: { "@lib/*": ["./lib-a/*"] } } }),
    );
    const params = {
      cache,
      kind: "resolver" as const,
      name: "myResolver",
      sourceFile,
      contextHash: undefined,
    };

    const first = await withCache({
      ...params,
      build: async (_plugins, trackDependency) => {
        trackDependency(ancestorTsconfig);
        return builtBundle("built from lib-a");
      },
    });
    expect(first.code).toBe("built from lib-a");

    fs.writeFileSync(
      ancestorTsconfig,
      JSON.stringify({ compilerOptions: { paths: { "@lib/*": ["./lib-b/*"] } } }),
    );

    const rebuild = vi.fn(async () => builtBundle("built from lib-b"));
    const second = await withCache({ ...params, build: rebuild });

    expect(rebuild).toHaveBeenCalledOnce();
    expect(second.code).toBe("built from lib-b");
  });

  // A tracked file disappearing changes the hash rather than throwing, so it
  // still has to land on a cache miss.
  test("invalidates the entry when a tracked file is deleted", async () => {
    const cache = createBundleCache(createCacheStore({ cacheDir }));
    const sourceFile = writeFile("src/resolver.ts", "export default {}");
    const tsconfig = writeFile("tsconfig.json", JSON.stringify({ compilerOptions: {} }));
    const params = {
      cache,
      kind: "resolver" as const,
      name: "myResolver",
      sourceFile,
      contextHash: undefined,
    };

    await withCache({
      ...params,
      build: async (_plugins, trackDependency) => {
        trackDependency(tsconfig);
        return builtBundle("built with tsconfig");
      },
    });

    fs.rmSync(tsconfig);

    const rebuild = vi.fn(async () => builtBundle("built without tsconfig"));
    expect((await withCache({ ...params, build: rebuild })).code).toBe("built without tsconfig");
    expect(rebuild).toHaveBeenCalledOnce();
  });

  // The walk reports directories it passed over as well, so a tsconfig.json
  // appearing in one later has to invalidate the entry even though the build
  // that saved it never read that file.
  test("invalidates the entry when a tracked but absent file is created", async () => {
    const cache = createBundleCache(createCacheStore({ cacheDir }));
    const sourceFile = writeFile("src/resolver.ts", "export default {}");
    const laterTsconfig = path.join(tmpDir, "src", "tsconfig.json");
    const params = {
      cache,
      kind: "resolver" as const,
      name: "myResolver",
      sourceFile,
      contextHash: undefined,
    };

    const first = await withCache({
      ...params,
      build: async (_plugins, trackDependency) => {
        trackDependency(laterTsconfig);
        return builtBundle("built without nearer tsconfig");
      },
    });
    expect(first.code).toBe("built without nearer tsconfig");

    const cachedRebuild = vi.fn(async () => builtBundle("should not run"));
    expect((await withCache({ ...params, build: cachedRebuild })).code).toBe(
      "built without nearer tsconfig",
    );
    expect(cachedRebuild).not.toHaveBeenCalled();

    fs.writeFileSync(
      laterTsconfig,
      JSON.stringify({ compilerOptions: { paths: { "@lib/*": ["./near/*"] } } }),
    );

    const rebuild = vi.fn(async () => builtBundle("built with nearer tsconfig"));
    expect((await withCache({ ...params, build: rebuild })).code).toBe(
      "built with nearer tsconfig",
    );
    expect(rebuild).toHaveBeenCalledOnce();
  });

  test("skips build when cache restores successfully", async () => {
    const cache = createBundleCache(createCacheStore({ cacheDir }));
    const sourceFile = writeFile("src/resolver.ts", "export default {}");
    cache.save({
      kind: "resolver",
      name: "myResolver",
      sourceFile,
      content: "bundled output",
      dependencyPaths: [sourceFile],
    });

    const build = vi.fn(async () => builtBundle("should not be called"));
    const result = await withCache({
      cache,
      kind: "resolver",
      name: "myResolver",
      sourceFile,
      contextHash: undefined,
      build,
    });

    expect(build).not.toHaveBeenCalled();
    expect(result.code).toBe("bundled output");
  });

  test("calls build and saves to cache on cache miss", async () => {
    const store = createCacheStore({ cacheDir });
    const cache = createBundleCache(store);
    const sourceFile = writeFile("src/resolver.ts", "export default {}");
    const build = vi.fn(async () => builtBundle("built output"));

    const result = await withCache({
      cache,
      kind: "resolver",
      name: "myResolver",
      sourceFile,
      contextHash: undefined,
      build,
    });

    expect(build).toHaveBeenCalledOnce();
    // build receives an array containing the dep-collector plugin
    const firstCallArgs = build.mock.calls[0] as unknown[];
    expect(firstCallArgs[0]).toHaveLength(1);
    expect(store.getEntry("resolver:myResolver")).toBeDefined();
    expect(result.code).toBe("built output");
  });

  test("reports the warnings of a restored bundle again, once per key", async () => {
    using warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const sourceFile = writeFile("src/adapter.ts", "export default {}");
    const warning = {
      type: "httpAdapterBundleLarge",
      message: "large",
      context: {
        name: "big",
        kind: "input",
        file: sourceFile,
        byteLength: 70000,
        recommendedBytes: 65536,
      },
    } as const;
    const build = async () => {
      reportWarning(warning, { onceKey: "httpAdapterBundleLarge:big" });
      return builtBundle("built output");
    };
    const bundle = (cache: BundleCache, run: typeof build) =>
      withCache({
        cache,
        kind: "http-adapter-input",
        name: "big",
        sourceFile,
        contextHash: undefined,
        build: run,
      });

    const firstRun = createCacheManager({ sdkVersion: "1.0.0", cacheDir });
    const first = await collectWarnings(async () => {
      await bundle(firstRun.bundleCache, build);
      await bundle(firstRun.bundleCache, build);
    });
    firstRun.finalize();
    resetPrintedWarnings();
    const rebuild = vi.fn(build);
    const secondRun = createCacheManager({ sdkVersion: "1.0.0", cacheDir });
    const second = await collectWarnings(async () => {
      await bundle(secondRun.bundleCache, rebuild);
      await bundle(secondRun.bundleCache, rebuild);
    });

    expect(first.warnings).toEqual([warning]);
    expect(rebuild).not.toHaveBeenCalled();
    expect(second.warnings).toEqual([warning]);
    expect(warn.mock.calls).toEqual([["large"], ["large"]]);
  });

  test.each([
    { case: "a warning without a type", stored: { warning: { message: "large" } } },
    {
      case: "a warning without a message",
      stored: { warning: { type: "httpAdapterBundleLarge" } },
    },
    {
      case: "a suggestion that is not a string",
      stored: { warning: { type: "httpAdapterBundleLarge", message: "large", suggestion: 1 } },
    },
    {
      case: "a context that is not an object",
      stored: { warning: { type: "httpAdapterBundleLarge", message: "large", context: 1 } },
    },
    {
      case: "a onceKey that is not a string",
      stored: { warning: { type: "httpAdapterBundleLarge", message: "large" }, onceKey: 1 },
    },
  ])("rebuilds a bundle whose cache entry holds $case", async ({ stored }) => {
    const sourceFile = writeFile("src/adapter.ts", "export default {}");
    const bundle = (cache: BundleCache, build: () => Promise<ReturnType<typeof builtBundle>>) =>
      withCache({
        cache,
        kind: "http-adapter-input",
        name: "big",
        sourceFile,
        contextHash: undefined,
        build,
      });
    const firstRun = createCacheManager({ sdkVersion: "1.0.0", cacheDir });
    await bundle(firstRun.bundleCache, async () => builtBundle("built output"));
    firstRun.finalize();
    const manifestPath = path.join(cacheDir, "manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    for (const entry of Object.values<Record<string, unknown>>(manifest.entries)) {
      entry.warnings = [stored];
    }
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));

    const rebuild = vi.fn(async () => builtBundle("rebuilt output"));
    await bundle(createCacheManager({ sdkVersion: "1.0.0", cacheDir }).bundleCache, rebuild);

    expect(rebuild).toHaveBeenCalledOnce();
  });

  test("passes contextHash through to tryRestore and save", async () => {
    const cache = createBundleCache(createCacheStore({ cacheDir }));
    const sourceFile = writeFile("src/job.ts", "export default {}");
    const build = vi.fn(async () => builtBundle("built output"));

    await withCache({
      cache,
      kind: "workflow-job",
      name: "myJob",
      sourceFile,
      contextHash: "hash-a",
      build,
    });
    expect(build).toHaveBeenCalledOnce();

    build.mockClear();
    const result = await withCache({
      cache,
      kind: "workflow-job",
      name: "myJob",
      sourceFile,
      contextHash: "hash-a",
      build,
    });
    expect(build).not.toHaveBeenCalled();
    expect(result.code).toBe("built output");

    build.mockClear();
    build.mockImplementation(async () => builtBundle("rebuilt output"));
    await withCache({
      cache,
      kind: "workflow-job",
      name: "myJob",
      sourceFile,
      contextHash: "hash-b",
      build,
    });
    expect(build).toHaveBeenCalledOnce();
  });

  test("keeps entries separate by namespace", async () => {
    const cache = createBundleCache(createCacheStore({ cacheDir }));
    const firstSourceFile = writeFile("src/first/resolver.ts", "export default {}");
    const secondSourceFile = writeFile("src/second/resolver.ts", "export default {}");
    const buildFirst = vi.fn(async () => builtBundle("first bundle"));
    const buildSecond = vi.fn(async () => builtBundle("second bundle"));

    await withCache({
      cache,
      kind: "resolver",
      namespace: "first",
      name: "getUser",
      sourceFile: firstSourceFile,
      contextHash: undefined,
      build: buildFirst,
    });
    await withCache({
      cache,
      kind: "resolver",
      namespace: "second",
      name: "getUser",
      sourceFile: secondSourceFile,
      contextHash: undefined,
      build: buildSecond,
    });

    buildFirst.mockClear();
    const result = await withCache({
      cache,
      kind: "resolver",
      namespace: "first",
      name: "getUser",
      sourceFile: firstSourceFile,
      contextHash: undefined,
      build: buildFirst,
    });

    expect(buildFirst).not.toHaveBeenCalled();
    expect(result.code).toBe("first bundle");
  });
});

describe("computeBundlerContextHash", () => {
  const baseParams = {
    sourceFile: "/tmp/src/resolver.ts",
    extraContext: "ctx",
  };

  test("returns the same hash for identical inputs", () => {
    const a = computeBundlerContextHash(baseParams);
    const b = computeBundlerContextHash(baseParams);

    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });

  test.each([
    ["sourceFile", {}, { sourceFile: "/tmp/src/executor.ts" }],
    ["extraContext", {}, { extraContext: "other" }],
    ["prefix", { prefix: "ENV_A=1" }, { prefix: "ENV_B=2" }],
    ["bundleLogLevel", { bundleLogLevel: "DEBUG" }, { bundleLogLevel: "WARN" }],
    [
      "bundleTreeshake",
      { bundleTreeshake: { propertyReadSideEffects: true } },
      { bundleTreeshake: { propertyReadSideEffects: false } },
    ],
    [
      "inlineSourcemapDependencySources",
      { inlineSourcemapDependencySources: false },
      { inlineSourcemapDependencySources: true },
    ],
    [
      "inlineSourcemapProjectSources",
      { inlineSourcemapProjectSources: {} },
      { inlineSourcemapProjectSources: { exclude: ["src/generated/**"] } },
    ],
  ])("returns different hash when %s differs", (_label, overrideA, overrideB) => {
    const a = computeBundlerContextHash({ ...baseParams, ...overrideA });
    const b = computeBundlerContextHash({ ...baseParams, ...overrideB });

    expect(a).not.toBe(b);
  });

  test("returns the same hash when bundleTreeshake is unset, empty, or reordered", () => {
    expect(computeBundlerContextHash({ ...baseParams, bundleTreeshake: {} })).toBe(
      computeBundlerContextHash(baseParams),
    );
    expect(
      computeBundlerContextHash({
        ...baseParams,
        bundleTreeshake: { moduleSideEffects: undefined },
      }),
    ).toBe(computeBundlerContextHash(baseParams));
    expect(
      computeBundlerContextHash({
        ...baseParams,
        bundleTreeshake: { annotations: true, propertyReadSideEffects: false },
      }),
    ).toBe(
      computeBundlerContextHash({
        ...baseParams,
        bundleTreeshake: { propertyReadSideEffects: false, annotations: true },
      }),
    );
  });

  test("returns different hash when tsconfig content differs", () => {
    const tsconfig1 = writeFile("tsconfig.json", '{"compilerOptions": {"strict": true}}');
    const tsconfig2 = writeFile("tsconfig2.json", '{"compilerOptions": {"strict": false}}');

    const a = computeBundlerContextHash({ ...baseParams, tsconfig: tsconfig1 });
    const b = computeBundlerContextHash({ ...baseParams, tsconfig: tsconfig2 });

    expect(a).not.toBe(b);
  });

  test("returns different hash when tsconfig is undefined vs specified", () => {
    const tsconfig = writeFile("tsconfig.json", '{"compilerOptions": {}}');

    const a = computeBundlerContextHash(baseParams);
    const b = computeBundlerContextHash({ ...baseParams, tsconfig });

    expect(a).not.toBe(b);
  });

  test("returns same hash when inlineSourcemapDependencySources lists the same packages in another order", () => {
    const a = computeBundlerContextHash({
      ...baseParams,
      inlineSourcemapDependencySources: ["kysely", "@scope/lib"],
    });
    const b = computeBundlerContextHash({
      ...baseParams,
      inlineSourcemapDependencySources: ["@scope/lib", "kysely"],
    });

    expect(a).toBe(b);
  });

  test("returns different hash when inlineSourcemapDependencySources lists different packages", () => {
    const a = computeBundlerContextHash({
      ...baseParams,
      inlineSourcemapDependencySources: ["kysely"],
    });
    const b = computeBundlerContextHash({
      ...baseParams,
      inlineSourcemapDependencySources: ["kysely", "zod"],
    });

    expect(a).not.toBe(b);
  });

  test("returns same hash when inlineSourcemapDependencySources is an empty list vs false", () => {
    const a = computeBundlerContextHash({ ...baseParams, inlineSourcemapDependencySources: [] });
    const b = computeBundlerContextHash({ ...baseParams, inlineSourcemapDependencySources: false });

    expect(a).toBe(b);
  });

  test("returns same hash when inlineSourcemapDependencySources is undefined vs false", () => {
    const a = computeBundlerContextHash({
      ...baseParams,
      inlineSourcemapDependencySources: undefined,
    });
    const b = computeBundlerContextHash({ ...baseParams, inlineSourcemapDependencySources: false });

    expect(a).toBe(b);
  });

  test("returns same hash when prefix is undefined vs empty string", () => {
    const a = computeBundlerContextHash({ ...baseParams, prefix: undefined });
    const b = computeBundlerContextHash({ ...baseParams, prefix: "" });

    expect(a).toBe(b);
  });
});
