import * as fs from "node:fs";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { resolveTSConfig } from "pkg-types";
import { aroundEach, describe, expect, test, vi } from "vitest";
import { type ProjectSourcesFilter } from "#/cli/bundler/sourcemap-sources";
import { createBundleCache } from "#/cli/cache/bundle-cache";
import { createCacheStore } from "#/cli/cache/store";
import { extractInlineSourcemap } from "#/cli/function/stack-trace";
import { importBundleMain } from "#/cli/test-helpers/consumer-project";
import { tempCwd } from "#/cli/test-helpers/temp-cwd";
import { assertDefined } from "#/utils/assert";
import { injectMocks } from "#/vitest/mock";
import { bundleResolvers } from "./bundler";
import type * as pkgTypes from "pkg-types";
import type * as rolldown from "rolldown";

let buildTracker: { active: number; maxActive: number } | undefined;
let concurrentBuildBarrier:
  | {
      calls: number;
      secondBuildStarted: Promise<void>;
      resolveFirstBuildStarted: () => void;
      resolveSecondBuildStarted: () => void;
    }
  | undefined;

type RolldownModule = typeof rolldown;
type PkgTypesModule = typeof pkgTypes;

vi.mock("rolldown", async (importOriginal) => {
  const original = await importOriginal<RolldownModule>();
  return {
    ...original,
    build: async (...args: Parameters<RolldownModule["build"]>) => {
      if (concurrentBuildBarrier) {
        concurrentBuildBarrier.calls++;
        if (concurrentBuildBarrier.calls === 1) {
          concurrentBuildBarrier.resolveFirstBuildStarted();
          await concurrentBuildBarrier.secondBuildStarted;
        } else {
          concurrentBuildBarrier.resolveSecondBuildStarted();
        }

        const options = args[0] as unknown as rolldown.BuildOptions;
        const input = options.input;
        if (typeof input !== "string") {
          throw new TypeError("Expected a string rolldown input");
        }
        let entry: string;
        if (fs.existsSync(input)) {
          entry = fs.readFileSync(input, "utf8");
        } else {
          const plugins = options.plugins as rolldown.Plugin[];
          const entryPlugin = plugins.find((plugin) => plugin.name === "tailor-virtual-entry");
          if (!entryPlugin || typeof entryPlugin.resolveId !== "function") {
            throw new Error("Virtual entry plugin was not configured");
          }
          const resolveId = entryPlugin.resolveId as unknown as (source: string) => unknown;
          const resolved = await resolveId(input);
          const resolvedId =
            typeof resolved === "string"
              ? resolved
              : resolved &&
                  typeof resolved === "object" &&
                  "id" in resolved &&
                  typeof resolved.id === "string"
                ? resolved.id
                : undefined;
          if (!resolvedId || typeof entryPlugin.load !== "function") {
            throw new Error(`Could not resolve virtual entry ${input}`);
          }
          const load = entryPlugin.load as unknown as (id: string) => unknown;
          const loaded = await load(resolvedId);
          entry =
            typeof loaded === "string"
              ? loaded
              : loaded &&
                  typeof loaded === "object" &&
                  "code" in loaded &&
                  typeof loaded.code === "string"
                ? loaded.code
                : "";
        }
        const sourcePath = entry.match(/from "([^"]+)"/)?.[1];
        if (!sourcePath) {
          throw new Error(`Could not find source import in ${input}`);
        }
        return {
          output: [{ code: fs.readFileSync(sourcePath, "utf8") }],
        } as unknown as Awaited<ReturnType<RolldownModule["build"]>>;
      }
      if (buildTracker) {
        buildTracker.active++;
        buildTracker.maxActive = Math.max(buildTracker.maxActive, buildTracker.active);
        await new Promise((resolve) => setTimeout(resolve, 20));
        buildTracker.active--;
        return {
          output: [{ code: "// mocked bundle" }],
        } as unknown as Awaited<ReturnType<RolldownModule["build"]>>;
      }
      return original.build(...args);
    },
  };
});

vi.mock("pkg-types", async (importOriginal) => {
  const original = await importOriginal<PkgTypesModule>();
  return { ...original, resolveTSConfig: vi.fn(async () => undefined) };
});

function writeSdkDependency(projectDir: string): void {
  const packageDir = path.join(projectDir, "node_modules", "@tailor-platform", "sdk");
  fs.mkdirSync(packageDir, { recursive: true });
  fs.writeFileSync(
    path.join(packageDir, "package.json"),
    JSON.stringify({
      name: "@tailor-platform/sdk",
      type: "module",
      exports: { ".": "./index.js", "./runtime": "./runtime.js" },
    }),
  );
  fs.writeFileSync(
    path.join(packageDir, "index.js"),
    "export const t = { object: () => ({ parse: ({ value }) => value }) };\n",
  );
  fs.writeFileSync(
    path.join(packageDir, "runtime.js"),
    "export const serializeDateFields = (field, value) => globalThis.__serializeDateFields(field, value);\n",
  );
}

describe("bundleResolvers", () => {
  test("does not throw when no resolver files match", async () => {
    using tmp = tempCwd("sdk-bundler-");
    fs.mkdirSync(path.join(tmp.dir, "src/backend/provisioning/resolver"), {
      recursive: true,
    });

    await expect(
      bundleResolvers({
        namespace: "provisioning",
        files: fs.globSync(path.resolve(tmp.dir, "./src/backend/provisioning/resolver/*.ts")),
        baseDir: tmp.dir,
      }),
    ).resolves.toEqual(new Map());
  });

  test("injects the permission guard into the entry file", async () => {
    using tmp = tempCwd("sdk-bundler-permission-");
    writeSdkDependency(tmp.dir);
    const resolverDir = path.join(tmp.dir, "src/backend/permissioncheck/resolver");
    fs.mkdirSync(resolverDir, { recursive: true });
    fs.writeFileSync(
      path.join(resolverDir, "protected.ts"),
      `export default {\n` +
        `  operation: "query",\n` +
        `  name: "protected",\n` +
        `  permission: [{ conditions: [[{ user: "_loggedIn" }, "=", true]], permit: true }],\n` +
        `  body: async () => 1,\n` +
        `  output: { type: "integer", metadata: {}, fields: {} },\n` +
        `};\n`,
    );

    const result = await bundleResolvers({
      namespace: "permissioncheck",
      files: fs.globSync(path.resolve(tmp.dir, "./src/backend/permissioncheck/resolver/*.ts")),
      baseDir: tmp.dir,
    });

    const entryContent = result.get("protected");

    expect(entryContent).toBeDefined();
    expect(entryContent).toContain("caller!==null");
    expect(entryContent).toContain("TailorErrors");
    expect(entryContent).toContain("access denied");
  });

  test("does not inject a guard when permission is omitted or allowAnonymous", async () => {
    using tmp = tempCwd("sdk-bundler-nopermission-");
    writeSdkDependency(tmp.dir);
    const resolverDir = path.join(tmp.dir, "src/backend/nopermission/resolver");
    fs.mkdirSync(resolverDir, { recursive: true });
    fs.writeFileSync(
      path.join(resolverDir, "open.ts"),
      `export default {\n` +
        `  operation: "query",\n` +
        `  name: "open",\n` +
        `  permission: "allowAnonymous",\n` +
        `  body: async () => 1,\n` +
        `  output: { type: "integer", metadata: {}, fields: {} },\n` +
        `};\n`,
    );

    const result = await bundleResolvers({
      namespace: "nopermission",
      files: fs.globSync(path.resolve(tmp.dir, "./src/backend/nopermission/resolver/*.ts")),
      baseDir: tmp.dir,
    });

    const entryContent = result.get("open");

    expect(entryContent).toBeDefined();
    expect(entryContent).not.toContain("access denied");
  });

  test("injects the namespace default into resolvers declaring no permission", async () => {
    using tmp = tempCwd("sdk-bundler-default-permission-");
    writeSdkDependency(tmp.dir);
    const resolverDir = path.join(tmp.dir, "resolver");
    fs.mkdirSync(resolverDir, { recursive: true });
    fs.writeFileSync(
      path.join(resolverDir, "inherits.ts"),
      `export default {\n` +
        `  operation: "query",\n` +
        `  name: "inherits",\n` +
        `  body: async () => 1,\n` +
        `  output: { type: "integer", metadata: {}, fields: {} },\n` +
        `};\n`,
    );
    fs.writeFileSync(
      path.join(resolverDir, "optedOut.ts"),
      `export default {\n` +
        `  operation: "query",\n` +
        `  name: "optedOut",\n` +
        `  permission: "allowAnonymous",\n` +
        `  body: async () => 1,\n` +
        `  output: { type: "integer", metadata: {}, fields: {} },\n` +
        `};\n`,
    );

    const result = await bundleResolvers({
      namespace: "defaulted",
      files: fs.globSync(path.resolve(tmp.dir, "./resolver/*.ts")),
      baseDir: tmp.dir,
      defaultPermission: [{ conditions: [[{ user: "_loggedIn" }, "=", true]], permit: true }],
    });

    expect(result.get("inherits")).toContain("caller!==null");
    expect(result.get("inherits")).toContain("access denied");
    expect(result.get("optedOut")).not.toContain("access denied");
  });

  test("calls the body with the bundled env in place of the one the call passes", async () => {
    using tmp = tempCwd("sdk-bundler-env-");
    using _mocks = injectMocks(globalThis);
    writeSdkDependency(tmp.dir);
    fs.writeFileSync(
      path.join(tmp.dir, "resolver.ts"),
      `export default {\n` +
        `  operation: "query",\n` +
        `  name: "env",\n` +
        `  body: ({ env }) => {\n` +
        `    const received = { ...env };\n` +
        `    env.ADDED_BY_BODY = true;\n` +
        `    return received;\n` +
        `  },\n` +
        `  output: { type: "integer", metadata: {}, fields: {} },\n` +
        `};\n`,
    );
    const env = {
      TEXT: `"double" 'single' \`tick\` \${value} </script> \\ \n\u2028`,
      COUNT: 2,
      ENABLED: false,
    };

    const result = await bundleResolvers({
      namespace: "env",
      files: [path.join(tmp.dir, "resolver.ts")],
      baseDir: tmp.dir,
      env,
    });

    const main = await importBundleMain({
      dir: tmp.dir,
      code: assertDefined(result.get("env"), "resolver bundle missing"),
    });
    const context = { input: {}, caller: null, env: { COUNT: 1, REMOVED: "previous deploy" } };
    await expect(main(context)).resolves.toEqual(env);
    await expect(main(context)).resolves.toEqual(env);
  });

  test("rebuilds a cached resolver when the namespace default changes", async () => {
    using tmp = tempCwd("sdk-bundler-default-permission-cache-");
    writeSdkDependency(tmp.dir);
    fs.writeFileSync(
      path.join(tmp.dir, "resolver.ts"),
      `export default {\n` +
        `  operation: "query",\n` +
        `  name: "cached",\n` +
        `  body: async () => 1,\n` +
        `  output: { type: "integer", metadata: {}, fields: {} },\n` +
        `};\n`,
    );
    const cache = createBundleCache(createCacheStore({ cacheDir: path.join(tmp.dir, ".cache") }));
    const bundle = (
      defaultPermission?: Parameters<typeof bundleResolvers>[0]["defaultPermission"],
    ) =>
      bundleResolvers({
        namespace: "cache",
        files: fs.globSync(path.resolve(tmp.dir, "./resolver.ts")),
        baseDir: tmp.dir,
        defaultPermission,
        cache,
      });

    const unguarded = await bundle();
    expect(unguarded.get("cached")).not.toContain("access denied");

    const guarded = await bundle([
      { conditions: [[{ user: "_loggedIn" }, "=", true]], permit: true },
    ]);
    expect(guarded.get("cached")).toContain("access denied");
  });

  test("resolves tsconfig relative to baseDir, not process.cwd()", async () => {
    using _tmp = tempCwd("sdk-bundler-tsconfig-");
    using tmp = tempDir("sdk-bundler-tsconfig-other-");
    const otherDir = tmp.dir;
    writeSdkDependency(otherDir);
    const resolverDir = path.join(otherDir, "src/backend/tsconfig-test/resolver");
    fs.mkdirSync(resolverDir, { recursive: true });
    fs.writeFileSync(
      path.join(resolverDir, "resolver.ts"),
      `export default {\n` +
        `  operation: "query",\n` +
        `  name: "tsconfig_resolver",\n` +
        `  body: async () => 1,\n` +
        `  output: { type: "integer", metadata: {}, fields: {} },\n` +
        `};\n`,
    );

    await bundleResolvers({
      namespace: "tsconfig-test",
      files: fs.globSync(path.resolve(otherDir, "./src/backend/tsconfig-test/resolver/*.ts")),
      baseDir: otherDir,
    });

    expect(resolveTSConfig).toHaveBeenCalledWith(otherDir);
  });

  test("rebuilds a cached resolver when its imported project's tsconfig paths change", async () => {
    using tmp = tempCwd("sdk-bundler-tsconfig-cache-");
    writeSdkDependency(tmp.dir);
    const rootTsconfig = path.join(tmp.dir, "tsconfig.json");
    const importedTsconfig = path.join(tmp.dir, "feature", "tsconfig.json");
    fs.mkdirSync(path.join(tmp.dir, "feature"), { recursive: true });
    fs.mkdirSync(path.join(tmp.dir, "lib-a"), { recursive: true });
    fs.mkdirSync(path.join(tmp.dir, "lib-b"), { recursive: true });
    fs.writeFileSync(rootTsconfig, JSON.stringify({}));
    fs.writeFileSync(
      importedTsconfig,
      JSON.stringify({
        compilerOptions: { baseUrl: ".", paths: { "@lib/*": ["../lib-a/*"] } },
      }),
    );
    fs.writeFileSync(path.join(tmp.dir, "lib-a", "value.ts"), 'export const value = "LIB_A";\n');
    fs.writeFileSync(path.join(tmp.dir, "lib-b", "value.ts"), 'export const value = "LIB_B";\n');
    fs.writeFileSync(
      path.join(tmp.dir, "feature", "entry.ts"),
      'export { value } from "@lib/value";\n',
    );
    fs.writeFileSync(
      path.join(tmp.dir, "resolver.ts"),
      `export default {
        operation: "query",
        name: "cached",
        body: async () => (await import("./feature/entry")).value,
        output: { type: "string", metadata: {}, fields: {} },
      };\n`,
    );
    const cache = createBundleCache(createCacheStore({ cacheDir: path.join(tmp.dir, ".cache") }));
    const bundle = () =>
      bundleResolvers({
        namespace: "cache",
        files: fs.globSync(path.resolve(tmp.dir, "./resolver.ts")),
        baseDir: tmp.dir,
        cache,
      });
    vi.mocked(resolveTSConfig)
      .mockResolvedValueOnce(rootTsconfig)
      .mockResolvedValueOnce(rootTsconfig);

    const first = await bundle();
    expect(first.get("cached")).toContain("LIB_A");

    fs.writeFileSync(
      importedTsconfig,
      JSON.stringify({
        compilerOptions: { baseUrl: ".", paths: { "@lib/*": ["../lib-b/*"] } },
      }),
    );

    const second = await bundle();
    expect(second.get("cached")).toContain("LIB_B");
    expect(second.get("cached")).not.toContain("LIB_A");
  });

  test("embeds the source text of installed packages in inline sourcemaps when asked to", async () => {
    using tmp = tempCwd("sdk-bundler-sourcemap-with-deps-");
    writeSdkDependency(tmp.dir);
    const libDir = path.join(tmp.dir, "node_modules", "installed-lib");
    fs.mkdirSync(libDir, { recursive: true });
    fs.writeFileSync(
      path.join(libDir, "package.json"),
      JSON.stringify({ name: "installed-lib", type: "module", main: "index.js" }),
    );
    fs.writeFileSync(
      path.join(libDir, "index.js"),
      "export const installedValue = () => 'INSTALLED_LIB_SOURCE';\n",
    );
    fs.writeFileSync(
      path.join(tmp.dir, "uses-lib.ts"),
      `import { installedValue } from "installed-lib";\n` +
        `export default {\n` +
        `  operation: "query",\n` +
        `  name: "usesLib",\n` +
        `  body: async () => installedValue(),\n` +
        `  output: { type: "string", metadata: {}, fields: {} },\n` +
        `};\n`,
    );

    const bundles = await bundleResolvers({
      namespace: "sourcemap",
      files: fs.globSync(path.resolve(tmp.dir, "./uses-lib.ts")),
      baseDir: tmp.dir,
      inlineSourcemap: true,
      inlineSourcemapDependencySources: true,
    });

    const traceMap = assertDefined(
      extractInlineSourcemap(assertDefined(bundles.get("usesLib"), "usesLib bundle missing")),
      "inline sourcemap missing",
    );
    expect(traceMap.sourcesContent?.some((text) => text?.includes("INSTALLED_LIB_SOURCE"))).toBe(
      true,
    );
  });

  test("leaves out the source text of project files matching an exclude glob in inline sourcemaps", async () => {
    using tmp = tempCwd("sdk-bundler-sourcemap-project-exclude-");
    writeSdkDependency(tmp.dir);
    fs.writeFileSync(
      path.join(tmp.dir, "own.ts"),
      `export default {\n` +
        `  operation: "query",\n` +
        `  name: "own",\n` +
        `  body: async () => "OWN_SOURCE",\n` +
        `  output: { type: "string", metadata: {}, fields: {} },\n` +
        `};\n`,
    );

    const sourceTexts = async (inlineSourcemapProjectSources?: ProjectSourcesFilter) => {
      const bundles = await bundleResolvers({
        namespace: "sourcemap",
        files: fs.globSync(path.resolve(tmp.dir, "./own.ts")),
        baseDir: tmp.dir,
        inlineSourcemap: true,
        inlineSourcemapProjectSources,
      });
      const traceMap = assertDefined(
        extractInlineSourcemap(assertDefined(bundles.get("own"), "own bundle missing")),
        "inline sourcemap missing",
      );
      return (traceMap.sourcesContent ?? []).filter((text): text is string => text != null);
    };

    const kept = await sourceTexts();
    const excluded = await sourceTexts({ root: tmp.dir, exclude: ["own.ts"] });

    expect(kept.some((text) => text.includes("OWN_SOURCE"))).toBe(true);
    expect(excluded.some((text) => text.includes("OWN_SOURCE"))).toBe(false);
  });

  describe("concurrency", () => {
    aroundEach(async (runTest) => {
      await runTest();
      vi.unstubAllEnvs();
      buildTracker = undefined;
      concurrentBuildBarrier = undefined;
    });

    test("isolates entry modules between concurrent namespaces", async () => {
      using tmp = tempCwd("sdk-bundler-isolation-");
      const firstResolverDir = path.join(tmp.dir, "first/resolver");
      const secondResolverDir = path.join(tmp.dir, "second/resolver");
      fs.mkdirSync(firstResolverDir, { recursive: true });
      fs.mkdirSync(secondResolverDir, { recursive: true });

      fs.writeFileSync(
        path.join(firstResolverDir, "shared.ts"),
        `export default {\n` +
          `  operation: "query",\n` +
          `  name: "shared",\n` +
          `  body: async () => "FIRST_NAMESPACE_MARKER",\n` +
          `  output: { type: "string", metadata: {}, fields: {} },\n` +
          `};\n`,
      );
      fs.writeFileSync(
        path.join(secondResolverDir, "shared.ts"),
        `export default {\n` +
          `  operation: "query",\n` +
          `  name: "shared",\n` +
          `  body: async () => "SECOND_NAMESPACE_MARKER",\n` +
          `  output: { type: "string", metadata: {}, fields: {} },\n` +
          `};\n`,
      );

      let resolveFirstBuildStarted!: () => void;
      let resolveSecondBuildStarted!: () => void;
      const firstBuildStarted = new Promise<void>((resolve) => {
        resolveFirstBuildStarted = resolve;
      });
      const secondBuildStarted = new Promise<void>((resolve) => {
        resolveSecondBuildStarted = resolve;
      });
      concurrentBuildBarrier = {
        calls: 0,
        secondBuildStarted,
        resolveFirstBuildStarted,
        resolveSecondBuildStarted,
      };

      const firstBuild = bundleResolvers({
        namespace: "first",
        files: fs.globSync(path.resolve(tmp.dir, "./first/resolver/*.ts")),
        baseDir: tmp.dir,
      });
      await firstBuildStarted;
      const secondBuild = bundleResolvers({
        namespace: "second",
        files: fs.globSync(path.resolve(tmp.dir, "./second/resolver/*.ts")),
        baseDir: tmp.dir,
      });

      const [firstBundles, secondBundles] = await Promise.all([firstBuild, secondBuild]);
      const firstCode = firstBundles.get("shared");
      const secondCode = secondBundles.get("shared");

      expect(firstCode).toContain("FIRST_NAMESPACE_MARKER");
      expect(firstCode).not.toContain("SECOND_NAMESPACE_MARKER");
      expect(secondCode).toContain("SECOND_NAMESPACE_MARKER");
      expect(secondCode).not.toContain("FIRST_NAMESPACE_MARKER");
      expect(fs.existsSync(path.join(tmp.dir, ".tailor-sdk/resolvers/shared.entry.js"))).toBe(
        false,
      );
    });

    test("caps concurrent rolldown.build invocations to TAILOR_BUNDLE_CONCURRENCY", async () => {
      using tmp = tempCwd("sdk-bundler-conc-");
      const resolverDir = path.join(tmp.dir, "src/backend/concurrency/resolver");
      fs.mkdirSync(resolverDir, { recursive: true });

      const fileCount = 8;
      for (let i = 0; i < fileCount; i++) {
        fs.writeFileSync(
          path.join(resolverDir, `resolver_${i}.ts`),
          `export default {\n` +
            `  operation: "query",\n` +
            `  name: "resolver_${i}",\n` +
            `  body: async () => ${i},\n` +
            `  output: { type: "integer", metadata: {}, fields: {} },\n` +
            `};\n`,
        );
      }

      vi.stubEnv("TAILOR_BUNDLE_CONCURRENCY", "2");
      buildTracker = { active: 0, maxActive: 0 };

      await bundleResolvers({
        namespace: "concurrency",
        files: fs.globSync(path.resolve(tmp.dir, "./src/backend/concurrency/resolver/*.ts")),
        baseDir: tmp.dir,
      });

      expect(buildTracker.maxActive).toBeGreaterThan(0);
      expect(buildTracker.maxActive).toBeLessThanOrEqual(2);
    });
  });

  test("rejects a resolver that references process.env", async () => {
    using tmp = tempCwd("sdk-bundler-forbidden-global-");
    writeSdkDependency(tmp.dir);
    const resolverDir = path.join(tmp.dir, "src/backend/nodeglobal/resolver");
    fs.mkdirSync(resolverDir, { recursive: true });
    fs.writeFileSync(
      path.join(resolverDir, "leaky.ts"),
      `export default {\n` +
        `  operation: "query",\n` +
        `  name: "leaky",\n` +
        `  permission: "allowAnonymous",\n` +
        `  body: async () => (process.env.SOME_FLAG === "1" ? 1 : 0),\n` +
        `  output: { type: "integer", metadata: {}, fields: {} },\n` +
        `};\n`,
    );

    await expect(
      bundleResolvers({
        namespace: "nodeglobal",
        files: fs.globSync(path.resolve(tmp.dir, "./src/backend/nodeglobal/resolver/*.ts")),
        baseDir: tmp.dir,
      }),
    ).rejects.toThrow(
      /Resolver "leaky" references a global unavailable in the Tailor Platform runtime: process/,
    );
  });

  function writeBufferEncodingPackage(projectDir: string, name: string): void {
    const packageDir = path.join(projectDir, "node_modules", name);
    fs.mkdirSync(packageDir, { recursive: true });
    fs.writeFileSync(
      path.join(packageDir, "package.json"),
      JSON.stringify({ name, type: "module", exports: { ".": "./index.js" } }),
    );
    fs.writeFileSync(
      path.join(packageDir, "index.js"),
      'export const encode = (text) => Buffer.from(text).toString("base64");\n',
    );
  }

  function writeEncodingResolver(projectDir: string, packageName: string): void {
    const resolverDir = path.join(projectDir, "src/backend/pkgglobal/resolver");
    fs.mkdirSync(resolverDir, { recursive: true });
    fs.writeFileSync(
      path.join(resolverDir, "encoder.ts"),
      `import { encode } from "${packageName}";\n` +
        `export default {\n` +
        `  operation: "query",\n` +
        `  name: "encoder",\n` +
        `  permission: "allowAnonymous",\n` +
        `  body: async () => encode("hi"),\n` +
        `  output: { type: "string", metadata: {}, fields: {} },\n` +
        `};\n`,
    );
  }

  test("bundles a resolver whose installed package references an allowed global", async () => {
    using tmp = tempCwd("sdk-bundler-allowed-package-global-");
    writeSdkDependency(tmp.dir);
    writeBufferEncodingPackage(tmp.dir, "allowed-buffer-lib");
    writeEncodingResolver(tmp.dir, "allowed-buffer-lib");

    const result = await bundleResolvers({
      namespace: "pkgglobal",
      files: fs.globSync(path.resolve(tmp.dir, "./src/backend/pkgglobal/resolver/*.ts")),
      baseDir: tmp.dir,
      allowedRuntimeGlobals: { "allowed-buffer-lib": ["Buffer"] },
    });

    expect(result.get("encoder")).toBeDefined();
  });
});

describe("bundleResolvers decimal", () => {
  const gateResolver = (as: string) =>
    `export default {\n` +
    `  operation: "query",\n` +
    `  name: "price",\n` +
    `  body: async () => globalThis.process?.env.__TAILOR_PLATFORM_BUNDLE_WITHOUT_DECIMAL,\n` +
    `  output: { type: "decimal", metadata: { ${as} }, fields: {} },\n` +
    `};\n`;

  const bundle = async (source: string, decimalDefault?: "decimal") => {
    using tmp = tempCwd("sdk-bundler-decimal-");
    writeSdkDependency(tmp.dir);
    fs.writeFileSync(path.join(tmp.dir, "resolver.ts"), source);
    const result = await bundleResolvers({
      namespace: "prices",
      files: fs.globSync(path.resolve(tmp.dir, "./resolver.ts")),
      baseDir: tmp.dir,
      ...(decimalDefault ? { decimalDefault } : {}),
    });
    return assertDefined(result.get("price"), "price bundle missing");
  };

  test("leaves the Decimal converter out of a resolver that keeps decimals as strings", async () => {
    expect(await bundle(gateResolver(""))).toMatch(/body:async\(\)=>(?:true|!0)\b/);
  });

  test("keeps the Decimal converter in a resolver that uses as: decimal", async () => {
    expect(await bundle(gateResolver('as: "decimal"'))).toMatch(/body:async\(\)=>(?:false|!1)\b/);
  });

  test("keeps the Decimal converter in a resolver whose field follows a decimal default", async () => {
    expect(await bundle(gateResolver('as: "default"'), "decimal")).toMatch(
      /body:async\(\)=>(?:false|!1)\b/,
    );
  });

  test("leaves the Decimal converter out of a resolver whose field follows the legacy default", async () => {
    expect(await bundle(gateResolver('as: "default"'))).toMatch(/body:async\(\)=>(?:true|!0)\b/);
  });

  test("keeps the Decimal converter under a decimal default even when no field declares it", async () => {
    expect(await bundle(gateResolver(""), "decimal")).toMatch(/body:async\(\)=>(?:false|!1)\b/);
  });
});

describe("bundleResolvers date default", () => {
  const dateOutputResolver =
    `export default {\n` +
    `  operation: "query",\n` +
    `  name: "today",\n` +
    `  body: async () => "2026-10-05",\n` +
    `  output: { type: "date", metadata: { as: "default" }, fields: {} },\n` +
    `};\n`;

  test("a temporal default folds into the bundle and serializes the date output", async () => {
    using tmp = tempCwd("sdk-bundler-date-default-");
    writeSdkDependency(tmp.dir);
    fs.writeFileSync(path.join(tmp.dir, "resolver.ts"), dateOutputResolver);

    const result = await bundleResolvers({
      namespace: "dates",
      files: fs.globSync(path.resolve(tmp.dir, "./resolver.ts")),
      baseDir: tmp.dir,
      dateDefault: "temporal",
    });

    const code = result.get("today");
    expect(code).toContain("__serializeDateFields");
  });

  test("the legacy default leaves a date output without `as` as a string", async () => {
    using tmp = tempCwd("sdk-bundler-date-legacy-");
    writeSdkDependency(tmp.dir);
    fs.writeFileSync(path.join(tmp.dir, "resolver.ts"), dateOutputResolver);

    const result = await bundleResolvers({
      namespace: "dates",
      files: fs.globSync(path.resolve(tmp.dir, "./resolver.ts")),
      baseDir: tmp.dir,
    });

    expect(result.get("today")).not.toContain("__serializeDateFields");
  });

  const gateResolver =
    `export default {\n` +
    `  operation: "query",\n` +
    `  name: "gates",\n` +
    `  body: async () => [globalThis.process?.env.__TAILOR_PLATFORM_BUNDLE_WITHOUT_DATE, globalThis.process?.env.__TAILOR_PLATFORM_BUNDLE_WITHOUT_TEMPORAL],\n` +
    `  output: { type: "string", metadata: {}, fields: {} },\n` +
    `};\n`;

  test("a temporal default keeps the Temporal converter when no declared field needs it", async () => {
    using tmp = tempCwd("sdk-bundler-date-default-gates-");
    writeSdkDependency(tmp.dir);
    fs.writeFileSync(path.join(tmp.dir, "resolver.ts"), gateResolver);

    const result = await bundleResolvers({
      namespace: "dates",
      files: fs.globSync(path.resolve(tmp.dir, "./resolver.ts")),
      baseDir: tmp.dir,
      dateDefault: "temporal",
    });

    expect(result.get("gates")).toMatch(/\[\s*(?:true|!0)\s*,\s*(?:false|!1)\s*\]/);
  });

  test("the legacy default leaves both converters out when no declared field needs them", async () => {
    using tmp = tempCwd("sdk-bundler-date-legacy-gates-");
    writeSdkDependency(tmp.dir);
    fs.writeFileSync(path.join(tmp.dir, "resolver.ts"), gateResolver);

    const result = await bundleResolvers({
      namespace: "dates",
      files: fs.globSync(path.resolve(tmp.dir, "./resolver.ts")),
      baseDir: tmp.dir,
    });

    expect(result.get("gates")).toMatch(/\[\s*(?:true|!0)\s*,\s*(?:true|!0)\s*\]/);
  });

  test("rebuilds a cached resolver when the date default changes", async () => {
    using tmp = tempCwd("sdk-bundler-date-default-cache-");
    writeSdkDependency(tmp.dir);
    fs.writeFileSync(path.join(tmp.dir, "resolver.ts"), dateOutputResolver);
    const cache = createBundleCache(createCacheStore({ cacheDir: path.join(tmp.dir, ".cache") }));
    const bundle = (dateDefault?: Parameters<typeof bundleResolvers>[0]["dateDefault"]) =>
      bundleResolvers({
        namespace: "dates",
        files: fs.globSync(path.resolve(tmp.dir, "./resolver.ts")),
        baseDir: tmp.dir,
        dateDefault,
        cache,
      });

    expect((await bundle()).get("today")).not.toContain("__serializeDateFields");
    expect((await bundle("temporal")).get("today")).toContain("__serializeDateFields");
  });
});
