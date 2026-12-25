import * as fs from "node:fs";
import * as path from "pathe";
import { describe, expect, test, vi } from "vitest";
import { createBundleCache } from "#/cli/cache/bundle-cache";
import { createCacheStore } from "#/cli/cache/store";
import { errorToJson } from "#/cli/errors/error-json";
import { extractInlineSourcemap } from "#/cli/function/stack-trace";
import { normalizeFilePath, type StartContext } from "#/cli/services/workflow/start-context";
import { originalPositionAt } from "#/cli/test-helpers/sourcemap";
import { tempCwd } from "#/cli/test-helpers/temp-cwd";
import { logger } from "#/cli/ui/logger";
import { assertDefined } from "#/utils/assert";
import { buildFunctionBundle, type BuildFunctionBundleOptions } from "./function-bundle";

function writeFunction(projectDir: string, source: string): string {
  const sourceFile = path.join(projectDir, "src/function.ts");
  fs.mkdirSync(path.dirname(sourceFile), { recursive: true });
  fs.writeFileSync(sourceFile, source);
  return sourceFile;
}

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

function writeEncodingFunction(projectDir: string, packageName: string): string {
  writeBufferEncodingPackage(projectDir, packageName);
  return writeFunction(
    projectDir,
    `import { encode } from "${packageName}";\n` +
      `export default async () => encode("OWN_SOURCE");\n`,
  );
}

function bundle(
  sourceFile: string,
  options: Partial<BuildFunctionBundleOptions> = {},
): Promise<string> {
  return buildFunctionBundle({
    kind: "executor",
    name: "fn",
    sourceFile,
    tsconfig: undefined,
    runtimeGlobals: { label: 'Function "fn"' },
    entry: (absoluteSourcePath) => `export { default as main } from "${absoluteSourcePath}";\n`,
    ...options,
  });
}

function writeUnloadableCliPackage(projectDir: string): void {
  const packageDir = path.join(projectDir, "node_modules", "@tailor-platform", "sdk");
  fs.mkdirSync(packageDir, { recursive: true });
  fs.writeFileSync(
    path.join(packageDir, "package.json"),
    JSON.stringify({
      name: "@tailor-platform/sdk",
      type: "module",
      exports: { ".": "./index.mjs", "./cli": "./cli.mjs" },
    }),
  );
  fs.writeFileSync(
    path.join(packageDir, "index.mjs"),
    `export const definePlugins = (...plugins) => plugins;\n`,
  );
  fs.writeFileSync(
    path.join(packageDir, "cli.mjs"),
    `import "./binding.node";\nexport { apiCall, getOAuth2Client as getOAuth2Client, logger, TAILOR_LOCK_FILENAME };\nconst apiCall = () => 1;\nconst getOAuth2Client = () => 2;\nconst logger = { info: () => 3 };\nconst TAILOR_LOCK_FILENAME = "tailor.lock.json";\n`,
  );
  fs.writeFileSync(path.join(packageDir, "binding.node"), Buffer.from([0xff, 0xfe, 0x00, 0x80]));
}

describe("buildFunctionBundle CLI entry point", () => {
  function writeModules(projectDir: string, modules: Record<string, string>): string {
    const sourceFile = writeFunction(projectDir, modules["function.ts"] ?? "");
    for (const [name, source] of Object.entries(modules)) {
      if (name !== "function.ts")
        fs.writeFileSync(path.join(path.dirname(sourceFile), name), source);
    }
    return sourceFile;
  }

  test("bundles a function from a source that only mentions the CLI entry point in code that is removed", async () => {
    using tmp = tempCwd("sdk-function-bundle-cli-entry-");
    writeUnloadableCliPackage(tmp.dir);
    const sourceFile = writeFunction(
      tmp.dir,
      `import { apiCall } from "@tailor-platform/sdk/cli";\n` +
        `const deployOnly = () => apiCall({ endpoint: "Ping" });\n` +
        `export default async () => "OWN_SOURCE";\n`,
    );

    const code = await bundle(sourceFile);

    expect(code).toContain("OWN_SOURCE");
    expect(code).not.toContain("@tailor-platform/sdk/cli");
  });

  test("bundles a function that imports several names, one of them renamed, from the CLI entry point", async () => {
    using tmp = tempCwd("sdk-function-bundle-cli-entry-names-");
    writeUnloadableCliPackage(tmp.dir);
    const sourceFile = writeFunction(
      tmp.dir,
      `import { apiCall, getOAuth2Client as client } from "@tailor-platform/sdk/cli";\n` +
        `export default async () => "OWN_SOURCE";\n`,
    );

    await expect(bundle(sourceFile)).resolves.toContain("OWN_SOURCE");
  });

  test("bundles a function whose helper re-exports names from the CLI entry point", async () => {
    using tmp = tempCwd("sdk-function-bundle-cli-entry-reexport-");
    writeUnloadableCliPackage(tmp.dir);
    const sourceFile = writeModules(tmp.dir, {
      "function.ts":
        `import { apiCall, getOAuth2Client } from "./helper";\n` +
        `export default async () => "OWN_SOURCE";\n`,
      "helper.ts": `export { apiCall, getOAuth2Client as getOAuth2Client } from "@tailor-platform/sdk/cli";\n`,
    });

    await expect(bundle(sourceFile)).resolves.toContain("OWN_SOURCE");
  });

  test("bundles modules at different depths that import different names from the CLI entry point", async () => {
    using tmp = tempCwd("sdk-function-bundle-cli-entry-depths-");
    writeUnloadableCliPackage(tmp.dir);
    const sourceFile = writeModules(tmp.dir, {
      "function.ts":
        `import { apiCall } from "@tailor-platform/sdk/cli";\n` +
        `import { first } from "./first";\n` +
        `export default async () => ["OWN_SOURCE", first];\n`,
      "first.ts": `import { second } from "./second";\nexport const first = second;\n`,
      "second.ts": `import { getOAuth2Client } from "@tailor-platform/sdk/cli";\nexport const second = 1;\n`,
    });

    await expect(bundle(sourceFile)).resolves.toContain("OWN_SOURCE");
  });

  test("bundles a function whose entry imports the CLI entry point by a bare specifier", async () => {
    using tmp = tempCwd("sdk-function-bundle-cli-entry-bare-entry-");
    writeUnloadableCliPackage(tmp.dir);
    const sourceFile = writeFunction(tmp.dir, `export default async () => "OWN_SOURCE";\n`);

    const code = await bundle(sourceFile, {
      entry: (absoluteSourcePath) =>
        `import { apiCall } from "@tailor-platform/sdk/cli";\n` +
        `export { default as main } from "${absoluteSourcePath}";\n`,
    });

    expect(code).toContain("OWN_SOURCE");
  });

  test.each([
    [
      "a call at the top level",
      {
        "config.ts": `import { logger } from "@tailor-platform/sdk/cli";\nlogger.info("x");\nexport const config = { name: "N" };\n`,
      },
      "config.ts",
    ],
    [
      "a constant at the top level",
      {
        "config.ts": `import { TAILOR_LOCK_FILENAME } from "@tailor-platform/sdk/cli";\nexport const config = { name: "N", lock: TAILOR_LOCK_FILENAME + ".bak" };\n`,
      },
      "config.ts",
    ],
    [
      "a namespace member at the top level",
      {
        "config.ts": `import * as cli from "@tailor-platform/sdk/cli";\ncli.apiCall();\nexport const config = { name: "N" };\n`,
      },
      "config.ts",
    ],
    [
      "a re-export of the entry point called at the top level",
      {
        "helpers.ts": `export { logger } from "@tailor-platform/sdk/cli";\n`,
        "config.ts": `import { logger } from "./helpers";\nlogger.info("x");\nexport const config = { name: "N" };\n`,
      },
      "helpers.ts",
    ],
    [
      "a call inside a function that runs on the Platform",
      {
        "config.ts": `import { apiCall } from "@tailor-platform/sdk/cli";\nexport const config = { name: "N", run: () => apiCall() };\n`,
      },
      "config.ts",
    ],
    [
      "a constant compared inside a function that runs on the Platform",
      {
        "config.ts": `import { TAILOR_LOCK_VERSION } from "@tailor-platform/sdk/cli";\nexport const config = { name: "N", run: () => TAILOR_LOCK_VERSION === 2 };\n`,
      },
      "config.ts",
    ],
  ])(
    "rejects the build and names the module when code that runs on the Platform uses the CLI entry point through %s",
    async (_label, modules, culprit) => {
      using tmp = tempCwd("sdk-function-bundle-cli-entry-used-");
      writeUnloadableCliPackage(tmp.dir);
      const sourceFile = writeModules(tmp.dir, {
        "function.ts": `import { config } from "./config";\nexport default async () => config.name;\n`,
        ...modules,
      });

      await expect(bundle(sourceFile)).rejects.toThrow(
        expect.objectContaining({
          code: "DEPLOY_ONLY_CLI_IMPORT",
          details: expect.stringContaining(culprit),
        }),
      );
    },
  );

  const pluginConfig = (registration: string) =>
    `import { definePlugins } from "@tailor-platform/sdk";\n` +
    `import { apiCall } from "@tailor-platform/sdk/cli";\n` +
    `type Definition = { site: string; build: () => unknown };\n` +
    `const frontend = (...definitions: Definition[]) => {\n` +
    `  if (definitions.length === 0) throw new Error("frontend requires a definition");\n` +
    `  return definitions;\n` +
    `};\n` +
    registration +
    `export const config = { name: "OWN_SOURCE" };\n`;

  const pluginRegistrations = {
    "an arrow function": `export const plugins = definePlugins(frontend({ site: "web", build: () => apiCall() }));\n`,
    "a function defined next to the registration": `const build = async () => { await apiCall(); };\nexport const plugins = definePlugins(frontend({ site: "web", build }));\n`,
  };

  test.each(
    Object.entries(pluginRegistrations).flatMap(([label, registration]) =>
      [false, true].flatMap((verbatimModuleSyntax) =>
        [undefined, { annotations: false }].map(
          (treeshake) => [label, registration, verbatimModuleSyntax, treeshake] as const,
        ),
      ),
    ),
  )(
    "bundles a function whose config registers a plugin that uses the CLI entry point in %s (verbatimModuleSyntax %s, treeshake %s)",
    async (_label, registration, verbatimModuleSyntax, treeshake) => {
      using tmp = tempCwd("sdk-function-bundle-cli-entry-plugin-");
      writeUnloadableCliPackage(tmp.dir);
      const tsconfig = path.join(tmp.dir, "tsconfig.json");
      fs.writeFileSync(
        tsconfig,
        JSON.stringify({
          compilerOptions: {
            module: "ESNext",
            target: "ES2022",
            moduleResolution: "bundler",
            ...(verbatimModuleSyntax && { verbatimModuleSyntax }),
          },
        }),
      );
      const sourceFile = writeModules(tmp.dir, {
        "function.ts": `import { config } from "./config";\nexport default async () => config.name;\n`,
        "config.ts": pluginConfig(registration),
      });

      await expect(bundle(sourceFile, { tsconfig, bundleTreeshake: treeshake })).resolves.toContain(
        "OWN_SOURCE",
      );
    },
  );

  test("rejects the build instead of dropping a plugins export that other code reads", async () => {
    using tmp = tempCwd("sdk-function-bundle-cli-entry-plugins-read-");
    writeUnloadableCliPackage(tmp.dir);
    const sourceFile = writeModules(tmp.dir, {
      "function.ts": `import { config } from "./config";\nexport default async () => config.count;\n`,
      "config.ts":
        pluginConfig(
          `export const plugins = [frontend({ site: "web", build: () => apiCall() })];\n`,
        ) + `export const count = plugins.length;\n`,
    });

    await expect(bundle(sourceFile)).rejects.toThrow(
      expect.objectContaining({ code: "DEPLOY_ONLY_CLI_IMPORT" }),
    );
  });

  test("rejects the build when code that runs on the Platform imports the CLI entry point dynamically", async () => {
    using tmp = tempCwd("sdk-function-bundle-cli-entry-dynamic-");
    writeUnloadableCliPackage(tmp.dir);
    const sourceFile = writeFunction(
      tmp.dir,
      `export default async () => (await import("@tailor-platform/sdk/cli")).apiCall();\n`,
    );

    await expect(bundle(sourceFile)).rejects.toThrow(
      expect.objectContaining({
        code: "DEPLOY_ONLY_CLI_IMPORT",
        details: expect.stringContaining("function.ts"),
      }),
    );
  });

  test("keeps a plugins export that another module imports when it is not a plugin registration", async () => {
    using tmp = tempCwd("sdk-function-bundle-plugins-export-");
    writeUnloadableCliPackage(tmp.dir);
    const sourceFile = writeModules(tmp.dir, {
      "function.ts": `import { plugins } from "./jobs";\nexport default async () => plugins[0];\n`,
      "jobs.ts": `export const plugins = ["OWN_SOURCE"];\n`,
    });

    await expect(bundle(sourceFile)).resolves.toContain("OWN_SOURCE");
  });

  test("bundles a function whose module only has text, a parameter name and a property name that look like CLI exports", async () => {
    using tmp = tempCwd("sdk-function-bundle-cli-entry-lookalike-");
    writeUnloadableCliPackage(tmp.dir);
    const sourceFile = writeFunction(
      tmp.dir,
      `import { logger } from "@tailor-platform/sdk/cli";\n` +
        `const read = (logger: { info: string }) => logger.info;\n` +
        `const holder = { logger: "OWN_SOURCE" };\n` +
        `export default async () => [read({ info: holder.logger }), "@tailor-platform/sdk/cli#logger"];\n`,
    );

    await expect(bundle(sourceFile)).resolves.toContain("OWN_SOURCE");
  });

  test("bundles a function whose helper re-exports everything from the CLI entry point", async () => {
    using tmp = tempCwd("sdk-function-bundle-cli-entry-export-star-");
    writeUnloadableCliPackage(tmp.dir);
    const sourceFile = writeModules(tmp.dir, {
      "function.ts":
        `import { apiCall } from "./helper";\n` +
        `const deployOnly = () => apiCall();\n` +
        `export default async () => "OWN_SOURCE";\n`,
      "helper.ts": `export * from "@tailor-platform/sdk/cli";\n`,
    });

    await expect(bundle(sourceFile)).resolves.toContain("OWN_SOURCE");
  });

  test("bundles a function that takes the CLI entry point as a namespace or a dynamic import", async () => {
    using tmp = tempCwd("sdk-function-bundle-cli-entry-namespace-");
    writeUnloadableCliPackage(tmp.dir);
    const sourceFile = writeFunction(
      tmp.dir,
      `import * as cli from "@tailor-platform/sdk/cli";\n` +
        `const viaNamespace = () => cli.apiCall();\n` +
        `const viaDynamic = async () => (await import("@tailor-platform/sdk/cli")).apiCall();\n` +
        `export default async () => "OWN_SOURCE";\n`,
    );

    await expect(bundle(sourceFile)).resolves.toContain("OWN_SOURCE");
  });

  test("still rejects a named import that another module does not export", async () => {
    using tmp = tempCwd("sdk-function-bundle-missing-export-");
    const sourceFile = writeModules(tmp.dir, {
      "function.ts": `import { missing } from "./helper";\nexport default async () => missing;\n`,
      "helper.ts": "export const present = 1;\n",
    });

    await expect(bundle(sourceFile)).rejects.toThrow("missing");
  });
});

describe("buildFunctionBundle runtime globals", () => {
  test("rejects a function that references a forbidden global, naming the function and its file", async () => {
    using tmp = tempCwd("sdk-function-bundle-forbidden-global-");
    const sourceFile = writeFunction(
      tmp.dir,
      `export default async () => (process.env.SOME_FLAG === "1" ? 1 : 0);\n`,
    );

    await expect(bundle(sourceFile)).rejects.toThrow(
      expect.objectContaining({
        message: expect.stringContaining(
          'Function "fn" references a global unavailable in the Tailor Platform runtime: process',
        ),
        details: expect.stringContaining("src/function.ts"),
      }),
    );
  });

  test("rejects an installed package that references a forbidden global and names the package", async () => {
    using tmp = tempCwd("sdk-function-bundle-package-global-");
    const sourceFile = writeEncodingFunction(tmp.dir, "buffer-lib");

    await expect(bundle(sourceFile)).rejects.toThrow(
      expect.objectContaining({ details: expect.stringContaining("buffer-lib") }),
    );
  });

  test("bundles an installed package whose global allowedRuntimeGlobals allows", async () => {
    using tmp = tempCwd("sdk-function-bundle-allowed-package-global-");
    const sourceFile = writeEncodingFunction(tmp.dir, "allowed-buffer-lib");

    await expect(
      bundle(sourceFile, {
        runtimeGlobals: { label: 'Function "fn"', allowed: { "allowed-buffer-lib": ["Buffer"] } },
      }),
    ).resolves.toContain("base64");
  });

  test("rejects a cached bundle once its package's forbidden global is no longer allowed", async () => {
    using tmp = tempCwd("sdk-function-bundle-cached-package-global-");
    using debugSpy = vi.spyOn(logger, "debug").mockImplementation(() => {});
    const sourceFile = writeEncodingFunction(tmp.dir, "cached-buffer-lib");
    const cache = createBundleCache(createCacheStore({ cacheDir: path.join(tmp.dir, ".cache") }));
    await bundle(sourceFile, {
      cache,
      runtimeGlobals: { label: 'Function "fn"', allowed: { "cached-buffer-lib": ["Buffer"] } },
    });

    await expect(bundle(sourceFile, { cache })).rejects.toThrow(
      expect.objectContaining({ details: expect.stringContaining("cached-buffer-lib") }),
    );
    expect(debugSpy).toHaveBeenCalledWith(expect.stringMatching(/cached.*fn/));
  });

  test("bundles a function that uses Web Standard globals", async () => {
    using tmp = tempCwd("sdk-function-bundle-web-standard-");
    const sourceFile = writeFunction(
      tmp.dir,
      `export default async () => (await fetch(new URL("https://example.com"))).status;\n`,
    );

    await expect(bundle(sourceFile)).resolves.toContain("example.com");
  });
});

describe("buildFunctionBundle start transform", () => {
  test("preserves error positions inside start arguments and normalized options", async () => {
    using tmp = tempCwd("sdk-function-bundle-start-arguments-");
    const sourceFile = writeFunction(
      tmp.dir,
      `const flow = { start: () => "UNTRANSFORMED" };
export default async (input) => flow.start(
  (() => {
    if (input.args) throw new Error("ARGS");
    return {};
  })(),
  (() => {
    if (input.options) throw new Error("OPTIONS");
    return { invoker: "admin" };
  })(),
);
`,
    );
    const startContext: StartContext = {
      authNamespace: "auth",
      modules: new Map([
        [
          normalizeFilePath(sourceFile),
          {
            sourceFile,
            localBindings: new Map([["flow", { kind: "workflow", name: "order-flow" }]]),
            exports: new Map(),
          },
        ],
      ]),
    };
    const code = await bundle(sourceFile, { startContext, inlineSourcemap: true });
    const traceMap = assertDefined(extractInlineSourcemap(code), "inline sourcemap missing");
    for (const [message, line, column] of [
      ["ARGS", 4, 20],
      ["OPTIONS", 8, 23],
    ] as const) {
      const messageOffset = code.indexOf(message);
      expect(messageOffset).toBeGreaterThan(-1);
      expect(
        originalPositionAt(traceMap, code, code.lastIndexOf("throw", messageOffset)),
      ).toMatchObject({
        source: expect.stringContaining("src/function.ts"),
        line,
        column,
      });
    }
  });

  test("keeps the code of a .start() call the start transform cannot rewrite", async () => {
    using tmp = tempCwd("sdk-function-bundle-start-undetectable-");
    const workflowFile = path.join(tmp.dir, "src/flow.ts");
    const sourceFile = writeFunction(
      tmp.dir,
      `import { flow } from "./flow";\nexport default async () => flow.start({});\n`,
    );
    fs.writeFileSync(workflowFile, `export const flow = { start: () => "UNTRANSFORMED" };\n`);
    const startContext: StartContext = {
      modules: new Map([
        [
          normalizeFilePath(workflowFile),
          { sourceFile: workflowFile, localBindings: new Map(), exports: new Map() },
        ],
      ]),
    };

    const rejection = await bundle(sourceFile, { startContext }).catch((error: unknown) => error);

    expect(errorToJson(rejection)).toMatchObject({
      error: {
        code: "WORKFLOW_START_TARGET_UNDETECTABLE",
        message: expect.stringMatching(/^src\/function\.ts: flow\.start\(\) cannot be rewritten: /),
        context: { importSource: "./flow", importedName: "flow" },
      },
    });
  });
  test.each([undefined, "auth"])(
    "preserves error positions after .start() with auth namespace %s",
    async (authNamespace) => {
      using tmp = tempCwd("sdk-function-bundle-start-transform-");
      const sourceFile = writeFunction(
        tmp.dir,
        `const flow = { start: () => "UNTRANSFORMED" };\n` +
          `export default async () => {\n` +
          `  await flow.start({}, { invoker: { namespace: "auth", machineUserName: "admin" } });\n` +
          `  throw new Error("AFTER_START");\n` +
          `};\n`,
      );
      const startContext: StartContext = {
        authNamespace,
        modules: new Map([
          [
            normalizeFilePath(sourceFile),
            {
              sourceFile,
              localBindings: new Map([["flow", { kind: "workflow", name: "order-flow" }]]),
              exports: new Map(),
            },
          ],
        ]),
      };

      const code = await bundle(sourceFile, { startContext, inlineSourcemap: true });
      expect(code).toMatch(/startWorkflow\(.order-flow./);
      const traceMap = assertDefined(extractInlineSourcemap(code), "inline sourcemap missing");
      expect(originalPositionAt(traceMap, code, code.indexOf("throw"))).toMatchObject({
        source: expect.stringContaining("src/function.ts"),
        line: 4,
        column: 2,
      });
    },
  );
});

describe("buildFunctionBundle comments", () => {
  test("strips annotation comments but keeps legal comments", async () => {
    using tmp = tempCwd("sdk-function-bundle-comments-");
    const sourceFile = writeFunction(
      tmp.dir,
      `/*! LEGAL_MARKER */\n` +
        `/* @__NO_SIDE_EFFECTS__ */\n` +
        `const makeBox = (value) => ({ value });\n` +
        `export default async (value) => [makeBox(value), makeBox(value)];\n`,
    );

    const code = await bundle(sourceFile);

    expect(code).toContain("LEGAL_MARKER");
    expect(code).not.toContain("@__PURE__");
    expect(code).not.toContain("@__NO_SIDE_EFFECTS__");
  });
});

describe("buildFunctionBundle cache", () => {
  test("rebuilds a cached bundle when a value its entry embeds changes", async () => {
    using tmp = tempCwd("sdk-function-bundle-cached-entry-");
    const sourceFile = writeFunction(tmp.dir, `export default async (value) => value;\n`);
    const cache = createBundleCache(createCacheStore({ cacheDir: path.join(tmp.dir, ".cache") }));
    const bundleEmbedding = (value: string) =>
      bundle(sourceFile, {
        cache,
        entry: (absoluteSourcePath) =>
          `import fn from "${absoluteSourcePath}";\n` +
          `export const main = () => fn(${JSON.stringify(value)});\n`,
      });

    expect(await bundleEmbedding("FIRST_VALUE")).toContain("FIRST_VALUE");
    expect(await bundleEmbedding("SECOND_VALUE")).toContain("SECOND_VALUE");
  });

  test.each<[string, (importedFile: string) => Partial<BuildFunctionBundleOptions>]>([
    ["the plugin's temporal option", () => ({ kyselyTemporal: true })],
    ["the list of unmapped sources", (importedFile) => ({ unmappedSources: [importedFile] })],
  ])("rebuilds a cached bundle when %s changes", async (_name, changed) => {
    using tmp = tempCwd("sdk-function-bundle-cached-option-");
    const importedFile = path.join(tmp.dir, "gate.ts");
    fs.writeFileSync(
      importedFile,
      `const readGate = () => ({\n` +
        `  temporal: globalThis.process?.env.__TAILOR_PLATFORM_BUNDLE_KYSELY_TEMPORAL === "true",\n` +
        `});\n` +
        `export const gate = readGate();\n`,
    );
    const sourceFile = writeFunction(
      tmp.dir,
      `import { gate } from "../gate";\nexport default async () => gate;\n`,
    );
    const options = {
      inlineSourcemap: true,
      cache: createBundleCache(createCacheStore({ cacheDir: path.join(tmp.dir, ".cache") })),
    };

    const before = await bundle(sourceFile, options);
    const after = await bundle(sourceFile, { ...options, ...changed(importedFile) });

    expect(after).not.toBe(before);
  });
});

describe("buildFunctionBundle kysely temporal", () => {
  const GATE = "__TAILOR_PLATFORM_BUNDLE_KYSELY_TEMPORAL";

  test("folds the gate a module the function imports reads", async () => {
    using tmp = tempCwd("sdk-function-bundle-kysely-temporal-");
    fs.writeFileSync(
      path.join(tmp.dir, "gate.ts"),
      `export const temporal = globalThis.process?.env.${GATE} === "true";\n`,
    );
    const sourceFile = writeFunction(
      tmp.dir,
      `import { temporal } from "../gate";\nexport default async () => temporal;\n`,
    );

    const withTemporal = await bundle(sourceFile, { kyselyTemporal: true });
    const withoutTemporal = await bundle(sourceFile);

    expect(withTemporal).not.toContain(GATE);
    expect(withTemporal).toMatch(/=>\s*(?:true|!0)/);
    expect(withoutTemporal).not.toContain(GATE);
    expect(withoutTemporal).toMatch(/=>\s*(?:false|!1)/);
  });
});

describe("buildFunctionBundle inline sourcemaps", () => {
  async function embeddedSourceTexts(
    options: Partial<BuildFunctionBundleOptions>,
    dirPrefix: string,
  ): Promise<string[]> {
    using tmp = tempCwd(dirPrefix);
    const sourceFile = writeEncodingFunction(tmp.dir, "sourcemap-lib");
    const code = await bundle(sourceFile, {
      runtimeGlobals: { label: 'Function "fn"', allowed: { "sourcemap-lib": ["Buffer"] } },
      inlineSourcemap: true,
      ...options,
    });
    const traceMap = assertDefined(extractInlineSourcemap(code), "inline sourcemap missing");
    return (traceMap.sourcesContent ?? []).filter((text): text is string => text != null);
  }

  test("leaves out the source text of installed packages but keeps the project's own by default", async () => {
    const texts = await embeddedSourceTexts({}, "sdk-function-bundle-sourcemap-");

    expect(texts.some((text) => text.includes('toString("base64")'))).toBe(false);
    expect(texts.some((text) => text.includes("OWN_SOURCE"))).toBe(true);
  });

  test("embeds the source text of installed packages when asked to", async () => {
    const texts = await embeddedSourceTexts(
      { inlineSourcemapDependencySources: true },
      "sdk-function-bundle-sourcemap-with-deps-",
    );

    expect(texts.some((text) => text.includes('toString("base64")'))).toBe(true);
  });

  test("produces deterministic bundles", async () => {
    using tmp = tempCwd("sdk-function-bundle-sourcemap-deterministic-");
    const sourceFile = writeFunction(tmp.dir, `export default async () => "STABLE_MARKER";\n`);

    const first = await bundle(sourceFile, { inlineSourcemap: true });

    expect(first).toContain("STABLE_MARKER");
    expect(await bundle(sourceFile, { inlineSourcemap: true })).toBe(first);
  });

  test("gives the same bundle when only the types of an unmapped source change", async () => {
    using tmp = tempCwd("sdk-function-bundle-sourcemap-unmapped-");
    const sourceFile = writeFunction(
      tmp.dir,
      `import { getDB } from "./generated";\n` +
        `export default async () => {\n` +
        `  throw new Error(getDB("OWN_SOURCE"));\n` +
        `};\n`,
    );
    const linkedDir = path.join(tmp.dir, "linked");
    fs.symlinkSync(path.dirname(sourceFile), linkedDir, "junction");
    const bundleWithFields = (fields: string) => {
      fs.writeFileSync(
        path.join(tmp.dir, "src/generated.ts"),
        `export interface Item {\n${fields}}\n` +
          `const createGetDB = () => (name: string) => name.toLowerCase();\n` +
          `export const getDB = createGetDB();\n`,
      );
      return bundle(sourceFile, {
        inlineSourcemap: true,
        unmappedSources: [path.join(linkedDir, "generated.ts")],
      });
    };

    const code = await bundleWithFields("  id: string;\n");

    expect(await bundleWithFields("  id: string;\n  memo: string;\n")).toBe(code);
    const traceMap = assertDefined(extractInlineSourcemap(code), "inline sourcemap missing");
    expect(originalPositionAt(traceMap, code, code.indexOf("throw"))).toMatchObject({
      source: expect.stringContaining("src/function.ts"),
      line: 3,
    });
  });
});
