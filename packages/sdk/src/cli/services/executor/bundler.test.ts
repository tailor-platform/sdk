import * as fs from "node:fs";
import * as path from "pathe";
import { describe, expect, test } from "vitest";
import { collectWarnings } from "#/cli/errors/warnings";
import { extractInlineSourcemap } from "#/cli/function/stack-trace";
import { importBundleMain } from "#/cli/test-helpers/consumer-project";
import { silenceLogger } from "#/cli/test-helpers/silence-logger";
import { tempCwd } from "#/cli/test-helpers/temp-cwd";
import { assertDefined } from "#/utils/assert";
import { injectMocks } from "#/vitest/mock";
import { bundleExecutors } from "./bundler";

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

function writeEncodingExecutor(projectDir: string, packageName: string): void {
  const executorDir = path.join(projectDir, "src/backend/pkgglobal/executor");
  fs.mkdirSync(executorDir, { recursive: true });
  fs.writeFileSync(
    path.join(executorDir, "encoder.ts"),
    `import { encode } from "${packageName}";\n` +
      `export default {\n` +
      `  name: "encoder",\n` +
      `  trigger: { kind: "schedule", cron: "0 12 * * *" },\n` +
      `  operation: { kind: "function", body: async () => { console.log(encode("hi")); } },\n` +
      `};\n`,
  );
}

describe("bundleExecutors", () => {
  test("does not throw when no executor files match", async () => {
    using tmp = tempCwd("sdk-bundler-");
    using _logger = silenceLogger("warn");
    fs.mkdirSync(path.join(tmp.dir, "src/backend/provisioning/executor"), {
      recursive: true,
    });

    const collected = await collectWarnings(() =>
      bundleExecutors({
        config: {
          files: ["./src/backend/provisioning/executor/*.ts"],
        },
        baseDir: tmp.dir,
      }),
    );

    expect(collected.value).toEqual(new Map());
    expect(collected.warnings).toEqual([
      {
        type: "serviceFilesNotFound",
        message: "No executor files found for patterns: ./src/backend/provisioning/executor/*.ts",
        context: { service: "executor", patterns: ["./src/backend/provisioning/executor/*.ts"] },
      },
    ]);
  });

  test("calls the body with the bundled env in place of the one the call passes", async () => {
    using tmp = tempCwd("sdk-bundler-executor-env-");
    using _mocks = injectMocks(globalThis);
    fs.writeFileSync(
      path.join(tmp.dir, "executor.ts"),
      `export default {\n` +
        `  name: "env",\n` +
        `  trigger: { kind: "schedule", cron: "0 12 * * *" },\n` +
        `  operation: {\n` +
        `    kind: "function",\n` +
        `    body: ({ env, cron }) => {\n` +
        `      const received = { cron, env: { ...env } };\n` +
        `      env.ADDED_BY_BODY = true;\n` +
        `      return received;\n` +
        `    },\n` +
        `  },\n` +
        `};\n`,
    );
    const env = {
      TEXT: `"double" 'single' \`tick\` \${value} </script> \\ \n\u2028`,
      COUNT: 2,
      ENABLED: false,
    };

    const result = await bundleExecutors({
      config: { files: ["./executor.ts"] },
      baseDir: tmp.dir,
      env,
    });

    const main = await importBundleMain({
      dir: tmp.dir,
      code: assertDefined(result.get("env"), "executor bundle missing"),
    });
    const args = { cron: "0 12 * * *", env: { COUNT: 1, REMOVED: "previous deploy" } };
    await expect(main(args)).resolves.toEqual({ cron: "0 12 * * *", env });
    await expect(main(args)).resolves.toEqual({ cron: "0 12 * * *", env });
  });

  test("rejects a Node built-in only when the executor uses it", async () => {
    using tmp = tempCwd("sdk-bundler-executor-builtin-");
    fs.writeFileSync(
      path.join(tmp.dir, "dep.ts"),
      `import * as fs from "node:fs";\nexport const read = () => fs.readFileSync("a");\nexport const id = (value: number) => value;\n`,
    );
    const bundleBody = (body: string) => {
      fs.writeFileSync(
        path.join(tmp.dir, "executor.ts"),
        `import { id, read } from "./dep";\n` +
          `export default {\n` +
          `  name: "builtin",\n` +
          `  trigger: { kind: "schedule", cron: "0 12 * * *" },\n` +
          `  operation: { kind: "function", body: () => ${body} },\n` +
          `};\n`,
      );
      return bundleExecutors({ config: { files: ["./executor.ts"] }, baseDir: tmp.dir });
    };

    expect((await bundleBody("id(1)")).get("builtin")).not.toContain("node:fs");
    await expect(bundleBody("read()")).rejects.toThrow(/Could not resolve "node:fs"/);
  });

  test("rejects an executor that references process.env", async () => {
    using tmp = tempCwd("sdk-bundler-executor-forbidden-global-");
    const executorDir = path.join(tmp.dir, "src/backend/nodeglobal/executor");
    fs.mkdirSync(executorDir, { recursive: true });
    fs.writeFileSync(
      path.join(executorDir, "leaky.ts"),
      `export default {\n` +
        `  name: "leaky",\n` +
        `  trigger: { kind: "schedule", cron: "0 12 * * *" },\n` +
        `  operation: {\n` +
        `    kind: "function",\n` +
        `    body: async () => {\n` +
        `      if (process.env.SOME_FLAG === "1") return;\n` +
        `    },\n` +
        `  },\n` +
        `};\n`,
    );

    await expect(
      bundleExecutors({
        config: { files: ["./src/backend/nodeglobal/executor/*.ts"] },
        baseDir: tmp.dir,
      }),
    ).rejects.toThrow(
      /Executor "leaky" references a global unavailable in the Tailor Platform runtime: process/,
    );
  });

  test("bundles an executor whose installed package references an allowed global", async () => {
    using tmp = tempCwd("sdk-bundler-executor-allowed-package-global-");
    writeBufferEncodingPackage(tmp.dir, "executor-allowed-buffer-lib");
    writeEncodingExecutor(tmp.dir, "executor-allowed-buffer-lib");

    const result = await bundleExecutors({
      config: { files: ["./src/backend/pkgglobal/executor/*.ts"] },
      baseDir: tmp.dir,
      allowedRuntimeGlobals: { "executor-allowed-buffer-lib": ["Buffer"] },
    });

    expect(result.get("encoder")).toBeDefined();
  });

  test("embeds the source text of installed packages in inline sourcemaps when asked to", async () => {
    using tmp = tempCwd("sdk-bundler-executor-sourcemap-with-deps-");
    writeBufferEncodingPackage(tmp.dir, "executor-sourcemap-lib");
    writeEncodingExecutor(tmp.dir, "executor-sourcemap-lib");

    const result = await bundleExecutors({
      config: { files: ["./src/backend/pkgglobal/executor/*.ts"] },
      baseDir: tmp.dir,
      allowedRuntimeGlobals: { "executor-sourcemap-lib": ["Buffer"] },
      inlineSourcemap: true,
      inlineSourcemapDependencySources: true,
    });

    const traceMap = assertDefined(
      extractInlineSourcemap(assertDefined(result.get("encoder"), "encoder bundle missing")),
      "inline sourcemap missing",
    );
    expect(traceMap.sourcesContent?.some((text) => text?.includes('toString("base64")'))).toBe(
      true,
    );
  });
});

describe("bundleExecutors date default", () => {
  function writeGateExecutor(projectDir: string): void {
    const executorDir = path.join(projectDir, "src/backend/dates/executor");
    fs.mkdirSync(executorDir, { recursive: true });
    fs.writeFileSync(
      path.join(executorDir, "mode.ts"),
      `export default {\n` +
        `  name: "mode",\n` +
        `  trigger: { kind: "schedule", cron: "0 12 * * *" },\n` +
        `  operation: { kind: "function", body: async () => globalThis.process?.env.__TAILOR_PLATFORM_BUNDLE_DATE_DEFAULT },\n` +
        `};\n`,
    );
  }

  test("folds the configured date default into executor bundles", async () => {
    using tmp = tempCwd("sdk-bundler-executor-date-default-");
    writeGateExecutor(tmp.dir);
    const result = await bundleExecutors({
      config: { files: ["./src/backend/dates/executor/*.ts"] },
      baseDir: tmp.dir,
      dateDefault: "temporal",
    });
    expect(result.get("mode")).toMatch(/["'`]temporal["'`]/);
  });

  test("leaves the gate unset under the legacy default", async () => {
    using tmp = tempCwd("sdk-bundler-executor-date-legacy-");
    writeGateExecutor(tmp.dir);
    const result = await bundleExecutors({
      config: { files: ["./src/backend/dates/executor/*.ts"] },
      baseDir: tmp.dir,
    });
    expect(result.get("mode")).not.toMatch(/["'`]temporal["'`]/);
  });
});
