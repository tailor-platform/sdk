import * as fs from "node:fs";
import { tempDir, tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { resolveTSConfig } from "pkg-types";
import { aroundAll, aroundEach, describe, expect, test, vi } from "vitest";
import { extractInlineSourcemap } from "#/cli/function/stack-trace";
import { importBundleMain } from "#/cli/test-helpers/consumer-project";
import { assertDefined } from "#/utils/assert";
import { injectMocks } from "#/vitest/mock";
import { bundleForRun, type ResolvedMachineUser } from "./bundle";
import type { DetectedFunction } from "./detect";
import type * as pkgTypes from "pkg-types";

type PkgTypesModule = typeof pkgTypes;

vi.mock("pkg-types", async (importOriginal) => {
  const original = await importOriginal<PkgTypesModule>();
  return { ...original, resolveTSConfig: vi.fn(async () => undefined) };
});

const defaultMachineUser: ResolvedMachineUser = {
  name: "test-machine-user",
  id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
  attributes: { role: "ADMIN" },
  attributeList: [],
};

const defaultWorkspaceId = "11111111-2222-3333-4444-555555555555";

describe("bundleForRun", () => {
  let testDir: string;

  aroundEach(async (runTest) => {
    testDir = tempDirForTest(".function-bundle-", { parent: import.meta.dirname });
    process.env.TAILOR_BUILD_OUTPUT_DIR = testDir;
    await runTest();
  });

  aroundAll(async (runSuite) => {
    await runSuite();
    delete process.env.TAILOR_BUILD_OUTPUT_DIR;
  });

  function bundle(
    fileName: string,
    source: string,
    detected: DetectedFunction,
    options?: Partial<Omit<Parameters<typeof bundleForRun>[0], "detected" | "sourceFile">>,
  ) {
    const sourceFile = path.join(testDir, fileName);
    fs.writeFileSync(sourceFile, source);
    return bundleForRun({
      detected,
      sourceFile,
      baseDir: testDir,
      machineUser: defaultMachineUser,
      workspaceId: defaultWorkspaceId,
      ...options,
    });
  }

  async function expectMainExport(bundledCode: string) {
    const main = await importBundleMain({ dir: testDir, code: bundledCode });
    expect(typeof main).toBe("function");
    return main;
  }

  describe("plain function", () => {
    test("resolves tsconfig from the provided baseDir", async () => {
      vi.mocked(resolveTSConfig).mockClear();
      const detected: DetectedFunction = { type: "plain", name: "tsconfig-base" };
      await bundle(
        "tsconfig-base.ts",
        `
export default function(input: any) {
  return { hello: input.name };
}
`,
        detected,
      );

      expect(resolveTSConfig).toHaveBeenCalledWith(testDir);
    });

    test("bundles a default-exported function as main", async () => {
      const detected: DetectedFunction = { type: "plain", name: "fn" };
      const result = await bundle(
        "fn.ts",
        `
export default function(input: any) {
  return { hello: input.name };
}
`,
        detected,
      );

      expect(result.scriptName).toBe("test-run--fn.js");
      expect(result.bundledCode).toContain("main");
      expect(result.bundledCode).toContain("export");
      await expectMainExport(result.bundledCode);
    });

    test("folds the gate of the kysely plugin's temporal option in what it bundles", async () => {
      const detected: DetectedFunction = { type: "plain", name: "gate" };
      const source = `
export default function() {
  return globalThis.process?.env.__TAILOR_PLATFORM_BUNDLE_KYSELY_TEMPORAL === "true";
}
`;

      const withTemporal = await bundle("gate-on.ts", source, detected, { kyselyTemporal: true });
      const withoutTemporal = await bundle("gate-off.ts", source, detected);

      expect(withTemporal.bundledCode).not.toContain("__TAILOR_PLATFORM_BUNDLE_KYSELY_TEMPORAL");
      expect(withTemporal.bundledCode).toMatch(/return\s*(?:true|!0)/);
      expect(withoutTemporal.bundledCode).not.toContain("__TAILOR_PLATFORM_BUNDLE_KYSELY_TEMPORAL");
      expect(withoutTemporal.bundledCode).toMatch(/return\s*(?:false|!1)/);
    });

    test("bundles a function that imports the CLI entry point without using it", async () => {
      const packageDir = path.join(testDir, "node_modules", "@tailor-platform", "sdk");
      fs.mkdirSync(packageDir, { recursive: true });
      fs.writeFileSync(
        path.join(packageDir, "package.json"),
        JSON.stringify({
          name: "@tailor-platform/sdk",
          type: "module",
          exports: { "./cli": "./cli.mjs" },
        }),
      );
      fs.writeFileSync(
        path.join(packageDir, "cli.mjs"),
        `import "./binding.node";\nexport const apiCall = () => 1;\n`,
      );
      fs.writeFileSync(
        path.join(packageDir, "binding.node"),
        Buffer.from([0xff, 0xfe, 0x00, 0x80]),
      );

      const result = await bundle(
        "uses-cli-entry.ts",
        `import { apiCall } from "@tailor-platform/sdk/cli";\nconst deployOnly = () => apiCall();\nexport default function() { return "OWN_SOURCE"; }\n`,
        { type: "plain", name: "uses-cli-entry" },
      );

      expect(result.bundledCode).toContain("OWN_SOURCE");
    });

    test("rejects a Node built-in only when the function uses it", async () => {
      fs.writeFileSync(
        path.join(testDir, "dep.ts"),
        `import * as fs from "node:fs";\nexport const read = () => fs.readFileSync("a");\nexport const id = (value: string) => value;\n`,
      );

      const result = await bundle(
        "uses-dep.ts",
        `import { id } from "./dep";\nexport default function() { return id("OWN_SOURCE"); }\n`,
        { type: "plain", name: "uses-dep" },
      );

      expect(result.bundledCode).not.toContain("node:fs");
      const main = await expectMainExport(result.bundledCode);
      expect(main({})).toBe("OWN_SOURCE");
      await expect(
        bundle(
          "reads.ts",
          `import { read } from "./dep";\nexport default function() { return read(); }\n`,
          { type: "plain", name: "reads" },
        ),
      ).rejects.toThrow(/Could not resolve "node:fs"/);
    });

    test("bundles a named-exported main function", async () => {
      const detected: DetectedFunction = { type: "plain", name: "named-main", namedMain: true };
      const result = await bundle(
        "named-main.ts",
        `
export function main(input: any) {
  return { hello: input.name };
}
`,
        detected,
      );

      expect(result.scriptName).toBe("test-run--named-main.js");
      expect(result.bundledCode).toContain("main");
      expect(result.bundledCode).toContain("export");
      await expectMainExport(result.bundledCode);
    });

    test("drops console calls below the configured logLevel", async () => {
      const detected: DetectedFunction = { type: "plain", name: "logs", namedMain: true };
      const result = await bundle(
        "logs.ts",
        `
export function main() {
  console.debug("debug");
  console.log("log");
  console.info("info");
  console.warn("warn");
  console.error("error");
  return true;
}
`,
        detected,
        { inlineSourcemap: false, bundleLogLevel: "WARN" },
      );

      expect(result.bundledCode).not.toContain("console.debug");
      expect(result.bundledCode).not.toContain("console.log");
      expect(result.bundledCode).not.toContain("console.info");
      expect(result.bundledCode).toContain("console.warn");
      expect(result.bundledCode).toContain("console.error");
    });

    test("drops an unused call whose argument reads properties when propertyReadSideEffects is false", async () => {
      const detected: DetectedFunction = { type: "plain", name: "reads", namedMain: true };
      const source = `
const make = /* @__NO_SIDE_EFFECTS__ */ (value: unknown) => ({ value });
const source = (globalThis as any).propertyReadMarker ?? { nested: { value: 1 } };
const unused = make(source.nested.value);
export function main() {
  return true;
}
`;

      const kept = await bundle("reads-kept.ts", source, detected);
      const dropped = await bundle("reads-dropped.ts", source, detected, {
        bundleTreeshake: { propertyReadSideEffects: false },
      });

      expect(kept.bundledCode).toContain("propertyReadMarker");
      expect(dropped.bundledCode).not.toContain("propertyReadMarker");
    });

    test("strips annotation comments but keeps legal comments", async () => {
      const detected: DetectedFunction = { type: "plain", name: "comments", namedMain: true };
      const result = await bundle(
        "comments.ts",
        `
/*! LEGAL_MARKER */
/* @__NO_SIDE_EFFECTS__ */
const makeBox = (value: unknown) => ({ value });
export function main(value: unknown) {
  return [makeBox(value), makeBox(value)];
}
`,
        detected,
      );

      expect(result.bundledCode).toContain("LEGAL_MARKER");
      expect(result.bundledCode).not.toContain("@__PURE__");
      expect(result.bundledCode).not.toContain("@__NO_SIDE_EFFECTS__");
    });
  });

  describe("SDK builder chains", () => {
    test("drops an unused call whose arguments hold a db builder chain", async () => {
      const detected: DetectedFunction = { type: "plain", name: "builders", namedMain: true };

      const result = await bundle(
        "builders.ts",
        `
import { db } from "@tailor-platform/sdk";
const define = /* @__NO_SIDE_EFFECTS__ */ (options: unknown) => ({ options });
const unused = define({ field: db.string().index().description("UNUSED_FIELD") });
export function main() {
  return 1;
}
`,
        detected,
      );

      expect(result.bundledCode).not.toContain("UNUSED_FIELD");
    });
  });

  describe("source text in inline sourcemaps", () => {
    interface EmbeddedSourceTextsOptions {
      inlineSourcemapDependencySources?: boolean;
    }

    async function embeddedSourceTexts(options: EmbeddedSourceTextsOptions): Promise<string[]> {
      const libDir = path.join(testDir, "node_modules", "function-sourcemap-lib");
      fs.mkdirSync(libDir, { recursive: true });
      fs.writeFileSync(
        path.join(libDir, "package.json"),
        JSON.stringify({ name: "function-sourcemap-lib", type: "module", main: "index.js" }),
      );
      fs.writeFileSync(
        path.join(libDir, "index.js"),
        "export const installedValue = () => 'INSTALLED_LIB_SOURCE';\n",
      );

      const result = await bundle(
        "uses-lib.ts",
        `import { installedValue } from "function-sourcemap-lib";\n` +
          `export function main() { return installedValue() + "OWN_SOURCE"; }\n`,
        { type: "plain", name: "uses-lib", namedMain: true },
        { inlineSourcemap: true, ...options },
      );
      const traceMap = assertDefined(
        extractInlineSourcemap(result.bundledCode),
        "inline sourcemap missing",
      );
      return (traceMap.sourcesContent ?? []).filter((text): text is string => text != null);
    }

    test("leaves out the source text of installed packages by default", async () => {
      const texts = await embeddedSourceTexts({});

      expect(texts.some((text) => text.includes("INSTALLED_LIB_SOURCE"))).toBe(false);
      expect(texts.some((text) => text.includes("OWN_SOURCE"))).toBe(true);
    });

    test("embeds the source text of installed packages when asked to", async () => {
      const texts = await embeddedSourceTexts({ inlineSourcemapDependencySources: true });

      expect(texts.some((text) => text.includes("INSTALLED_LIB_SOURCE"))).toBe(true);
    });
  });

  test("lists the project files it read, leaving out the generated entry, installed packages, and external modules", async () => {
    const libDir = path.join(testDir, "node_modules", "function-watch-lib");
    fs.mkdirSync(libDir, { recursive: true });
    fs.writeFileSync(
      path.join(libDir, "package.json"),
      JSON.stringify({ name: "function-watch-lib", type: "module", main: "index.js" }),
    );
    fs.writeFileSync(path.join(libDir, "index.js"), "export const libValue = () => 'LIB';\n");
    fs.writeFileSync(path.join(testDir, "helper.ts"), "export const helper = () => 'HELPER';\n");
    fs.writeFileSync(path.join(testDir, "barrel.ts"), `export { helper } from "./helper";\n`);
    fs.writeFileSync(path.join(testDir, "limits.ts"), "export const LIMIT = 10;\n");

    const result = await bundle(
      "uses-helper.ts",
      `import "@tailor-platform/sdk/cli";\n` +
        `import { helper } from "./barrel";\n` +
        `import { LIMIT } from "./limits";\n` +
        `import { libValue } from "function-watch-lib";\n` +
        `export function main() { return helper() + LIMIT + libValue(); }\n`,
      { type: "plain", name: "uses-helper", namedMain: true },
    );

    expect(result.sourceFiles.toSorted()).toEqual([
      path.join(testDir, "barrel.ts"),
      path.join(testDir, "helper.ts"),
      path.join(testDir, "limits.ts"),
      path.join(testDir, "uses-helper.ts"),
    ]);
  });

  describe("resolver", () => {
    test("resolves generated imports from the configured project directory", async () => {
      using tmp = tempDir("function-bundler-cross-project-");
      const root = tmp.dir;
      const projectDir = path.join(root, "project");
      const dependencyDir = path.join(projectDir, "node_modules", "@tailor-platform", "sdk");
      const outputDir = path.join(root, "invocation", ".tailor-sdk");
      fs.mkdirSync(dependencyDir, { recursive: true });
      fs.writeFileSync(
        path.join(dependencyDir, "package.json"),
        JSON.stringify({
          name: "@tailor-platform/sdk",
          type: "module",
          exports: { ".": "./index.js", "./runtime": "./runtime.js" },
        }),
      );
      fs.writeFileSync(
        path.join(dependencyDir, "index.js"),
        "export const t = { object: () => ({ parse: ({ value }) => value }) };\n",
      );
      fs.writeFileSync(
        path.join(dependencyDir, "runtime.js"),
        "export const serializeDateFields = (_, value) => value;\n",
      );
      const sourceFile = path.join(projectDir, "resolver.ts");
      fs.writeFileSync(
        sourceFile,
        "export default { body: ({ input }: { input: unknown }) => input };\n",
      );
      process.env.TAILOR_BUILD_OUTPUT_DIR = outputDir;

      const result = await bundleForRun({
        detected: { type: "resolver", name: "cross-project" },
        sourceFile,
        baseDir: projectDir,
        machineUser: defaultMachineUser,
        workspaceId: defaultWorkspaceId,
      });

      expect(result.bundledCode).not.toMatch(/from\s*["`']@tailor-platform\/sdk/);
    });

    test("bundles a resolver with validation wrapper", async () => {
      const detected: DetectedFunction = { type: "resolver", name: "add" };
      const result = await bundle(
        "resolver.ts",
        `
export default {
  operation: "query",
  name: "add",
  body: (ctx: any) => ctx.input.a + ctx.input.b,
  output: { type: "integer", metadata: {} },
};
`,
        detected,
      );

      expect(result.scriptName).toBe("test-run--add.js");
      expect(result.bundledCode).toContain("main");
      expect(result.bundledCode).toContain("export");
      expect(result.bundledCode).not.toMatch(/from\s*["`']@tailor-platform\/sdk/);
      // Validation wrapper should be present
      expect(result.bundledCode).toContain("input");
    });

    test("embeds machine user as user context", async () => {
      const detected: DetectedFunction = { type: "resolver", name: "userInfo" };
      const result = await bundle(
        "resolver-user.ts",
        `
export default {
  operation: "query",
  name: "userInfo",
  body: (ctx: any) => ctx.user,
  output: { type: "string", metadata: {} },
};
`,
        detected,
      );

      expect(result.bundledCode).toContain("machine_user");
      expect(result.bundledCode).toContain("ADMIN");
      expect(result.bundledCode).toContain(defaultMachineUser.id);
      expect(result.bundledCode).toContain(defaultWorkspaceId);
    });

    test("embeds machine user with null attributes (external auth)", async () => {
      const detected: DetectedFunction = { type: "resolver", name: "ext" };
      const machineUser: ResolvedMachineUser = {
        name: "external-user",
        id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
        attributes: null,
        attributeList: [],
      };
      const result = await bundle(
        "resolver-ext.ts",
        `
export default {
  operation: "query",
  name: "ext",
  body: (ctx: any) => ctx.user,
  output: { type: "string", metadata: {} },
};
`,
        detected,
        { machineUser },
      );

      expect(result.bundledCode).toContain("machine_user");
      expect(result.bundledCode).toContain(defaultWorkspaceId);
    });

    test("injects the permission guard when the resolver has one", async () => {
      const detected: DetectedFunction = {
        type: "resolver",
        name: "protected",
        permission: [{ conditions: [[{ user: "_loggedIn" }, "=", true]], permit: true }],
      };
      const result = await bundle(
        "resolver-permission.ts",
        `
export default {
  operation: "query",
  name: "protected",
  body: () => 1,
  output: { type: "integer", metadata: {} },
};
`,
        detected,
      );

      expect(result.bundledCode).toContain("TailorErrors");
      expect(result.bundledCode).toContain("access denied");
    });

    test("does not inject a guard when permission is omitted", async () => {
      const detected: DetectedFunction = { type: "resolver", name: "open" };
      const result = await bundle(
        "resolver-open.ts",
        `
export default {
  operation: "query",
  name: "open",
  body: () => 1,
  output: { type: "integer", metadata: {} },
};
`,
        detected,
      );

      expect(result.bundledCode).not.toContain("access denied");
    });

    test("injects the namespace default when the resolver declares no permission", async () => {
      const detected: DetectedFunction = { type: "resolver", name: "inherits" };
      const result = await bundle(
        "resolver-inherits.ts",
        `
export default {
  operation: "query",
  name: "inherits",
  body: () => 1,
  output: { type: "integer", metadata: {} },
};
`,
        detected,
        {
          defaultPermission: [{ conditions: [[{ user: "_loggedIn" }, "=", true]], permit: true }],
        },
      );

      expect(result.bundledCode).toContain("TailorErrors");
      expect(result.bundledCode).toContain("access denied");
    });

    test("lets the resolver's own permission override the namespace default", async () => {
      const detected: DetectedFunction = {
        type: "resolver",
        name: "opted-out",
        permission: "allowAnonymous",
      };
      const result = await bundle(
        "resolver-opted-out.ts",
        `
export default {
  operation: "query",
  name: "opted-out",
  body: () => 1,
  output: { type: "integer", metadata: {} },
};
`,
        detected,
        {
          defaultPermission: [{ conditions: [[{ user: "_loggedIn" }, "=", true]], permit: true }],
        },
      );

      expect(result.bundledCode).not.toContain("access denied");
    });
  });

  describe("executor", () => {
    test("bundles an executor extracting operation.body", async () => {
      const detected: DetectedFunction = { type: "executor", name: "test-executor" };
      const result = await bundle(
        "executor.ts",
        `
export default {
  name: "test-executor",
  trigger: { kind: "incomingWebhook" },
  operation: {
    kind: "function",
    body: (args: any) => { return { received: true }; },
  },
};
`,
        detected,
      );

      expect(result.scriptName).toBe("test-run--test-executor.js");
      expect(result.bundledCode).toContain("main");
      expect(result.bundledCode).toContain("export");
      await expectMainExport(result.bundledCode);
    });

    test("embeds machine user as actor context", async () => {
      const detected: DetectedFunction = { type: "executor", name: "test-actor" };
      const result = await bundle(
        "executor-actor.ts",
        `
export default {
  name: "test-actor",
  trigger: { kind: "incomingWebhook" },
  operation: {
    kind: "function",
    body: (args: any) => args.actor,
  },
};
`,
        detected,
      );

      expect(result.bundledCode).toContain("machine_user");
      expect(result.bundledCode).toContain("ADMIN");
      expect(result.bundledCode).toContain(defaultMachineUser.id);
      expect(result.bundledCode).toContain(defaultWorkspaceId);
    });
  });

  describe("workflow job", () => {
    test("bundles a workflow job with env injection", async () => {
      const detected: DetectedFunction = {
        type: "workflow-job",
        name: "my-job",
        exportName: "my_job",
      };
      const result = await bundle(
        "workflow.ts",
        `
export const my_job = {
  name: "my-job",
  trigger: () => {},
  body: (input: any, ctx: any) => ({ result: input, env: ctx.env }),
};

export default {
  name: "test-workflow",
  mainJob: my_job,
};
`,
        detected,
        { env: { APP_URL: "https://example.com", DEBUG: true } },
      );

      expect(result.scriptName).toBe("test-run--my-job.js");
      expect(result.bundledCode).toContain("main");
      expect(result.bundledCode).toContain("https://example.com");
      await expectMainExport(result.bundledCode);
    });

    test.each(["main", "input", "env", "invoker", "fallbackInvoker", "tailor"])(
      "runs a workflow job exported as %s",
      async (exportName) => {
        const detected: DetectedFunction = { type: "workflow-job", name: "my-job", exportName };
        const result = await bundle(
          "workflow-export-name.ts",
          `
export const ${exportName} = {
  name: "my-job",
  body: (input: any, ctx: any) => ({ input, env: ctx.env, invokerId: ctx.invoker.id }),
};
`,
          detected,
          { env: { APP_URL: "https://example.com" } },
        );
        using _mocks = injectMocks(globalThis);
        const main = await expectMainExport(result.bundledCode);

        await expect(main({ a: 1 })).resolves.toEqual({
          input: { a: 1 },
          env: { APP_URL: "https://example.com" },
          invokerId: defaultMachineUser.id,
        });
      },
    );
  });
});
