import * as fs from "node:fs";
import * as path from "pathe";
import { aroundEach, describe, expect, test, vi } from "vitest";
import { logger } from "#/cli/shared/logger";
import { silenceLogger } from "#/cli/shared/test-helpers/silence-logger";
import { createExecutorService } from "./service";

describe("createExecutorService.loadExecutors", () => {
  let tmpDir: string | undefined;

  aroundEach(async (runTest) => {
    await runTest();
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = undefined;
    }
  });

  function writeExecutor(name: string, source: string): string {
    if (!tmpDir) {
      // Place fixtures inside the SDK package so dynamic `import()` can resolve
      // `@tailor-platform/sdk` via the workspace node_modules tree. os.tmpdir()
      // would put them outside the workspace and break module resolution for
      // tests that exercise the actual import path.
      tmpDir = fs.realpathSync(
        fs.mkdtempSync(path.join(import.meta.dirname, ".executor-service-")),
      );
    }
    const file = path.join(tmpDir, name);
    fs.writeFileSync(file, source);
    return file;
  }

  function executorSource(name: string): string {
    return `
import { createExecutor, incomingWebhookTrigger } from "@tailor-platform/sdk";
export default createExecutor({
  name: "${name}",
  trigger: incomingWebhookTrigger({
    response: () => ({}),
  }),
  operation: {
    kind: "function",
    body: () => {},
  },
});
`;
  }

  test("loads executors with distinct names", async () => {
    const fileA = writeExecutor("a.ts", executorSource("executor-a"));
    const fileB = writeExecutor("b.ts", executorSource("executor-b"));

    const service = createExecutorService({
      config: { files: [fileA, fileB] },
      baseDir: process.cwd(),
    });
    await service.loadExecutors();

    expect(
      Object.values(service.executors)
        .map((e) => e.name)
        .toSorted(),
    ).toEqual(["executor-a", "executor-b"]);
  });

  test("reports an executor that fails validation as DEFINITION_INVALID", async () => {
    const file = writeExecutor(
      "invalid.ts",
      `
import { createExecutor, incomingWebhookTrigger } from "@tailor-platform/sdk";
const executor = createExecutor({
  name: "invalid",
  trigger: incomingWebhookTrigger({ response: () => ({}) }),
  operation: { kind: "function", body: () => {} },
});
executor.description = 1;
export default executor;
`,
    );

    const service = createExecutorService({ config: { files: [file] }, baseDir: process.cwd() });
    using _logger = silenceLogger("error");
    await expect(service.loadExecutors()).rejects.toMatchObject({
      code: "DEFINITION_INVALID",
      message: expect.stringMatching(/^Invalid executor:\n {2}- description: /),
      context: {
        kind: "executor",
        file,
        exportName: "default",
        issues: [{ path: ["description"] }],
      },
    });
    expect(vi.mocked(logger.error).mock.calls).toEqual([
      [expect.stringMatching(/Failed to load executor from .*invalid\.ts/)],
    ]);
  });

  test("reports an unbranded executor whose name the deploy rejects as DEFINITION_INVALID", async () => {
    const file = writeExecutor(
      "unbranded.ts",
      `
export default {
  name: "userCreated",
  trigger: { kind: "incomingWebhook" },
  operation: { kind: "function", body: () => {} },
};
`,
    );

    const service = createExecutorService({ config: { files: [file] }, baseDir: process.cwd() });
    using _logger = silenceLogger("error");
    await expect(service.loadExecutors()).rejects.toMatchObject({
      code: "DEFINITION_INVALID",
      context: { kind: "executor", file, exportName: "default", issues: [{ path: ["name"] }] },
    });
  });

  test("rejects two files declaring the same executor name", async () => {
    const fileA = writeExecutor("a.ts", executorSource("duplicate"));
    const fileB = writeExecutor("b.ts", executorSource("duplicate"));

    const service = createExecutorService({
      config: { files: [fileA, fileB] },
      baseDir: process.cwd(),
    });

    await expect(service.loadExecutors()).rejects.toMatchObject({
      code: "DEFINITION_NAME_DUPLICATE",
      context: {
        kind: "executor",
        duplicates: [
          {
            name: "duplicate",
            definitions: [
              { file: fileA, exportName: "default" },
              { file: fileB, exportName: "default" },
            ],
          },
        ],
      },
    });
  });

  test("exposes plugin executors to later loadExecutors() calls in a plugin-only configuration", async () => {
    const pluginFile = writeExecutor("plugin.ts", executorSource("plugin-executor"));

    const service = createExecutorService({ config: { files: [] }, baseDir: process.cwd() });
    // Deployment planning calls loadExecutors() again after the application
    // has loaded plugin-generated executor files; the plugin executor must be
    // visible in that second result or the plan omits it.
    await expect(service.loadExecutors()).resolves.toBeUndefined();
    await service.loadPluginExecutorFiles([pluginFile]);

    const executors = await service.loadExecutors();
    expect(Object.values(executors ?? {}).map((e) => e.name)).toEqual(["plugin-executor"]);
  });

  test("rejects a plugin-generated executor whose name collides with a user-defined one", async () => {
    const fileA = writeExecutor("a.ts", executorSource("shared-name"));
    const pluginFile = writeExecutor("plugin.ts", executorSource("shared-name"));

    const service = createExecutorService({ config: { files: [fileA] }, baseDir: process.cwd() });
    await service.loadExecutors();

    await expect(service.loadPluginExecutorFiles([pluginFile])).rejects.toMatchObject({
      code: "DEFINITION_NAME_DUPLICATE",
      context: { kind: "executor", duplicates: [{ name: "shared-name" }] },
    });
  });
});
