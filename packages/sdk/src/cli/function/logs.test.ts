import * as fs from "node:fs";
import { stripVTControlCharacters } from "node:util";
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError } from "@connectrpc/connect";
import { runCommand } from "@politty/zod";
import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import {
  FunctionErrorKind,
  FunctionExecution_Status,
  FunctionExecution_Type,
  FunctionExecutionSchema,
  FunctionExecutionSummarySchema,
  FunctionLogEntrySchema,
  FunctionLogSeverity,
  FunctionLogSource,
} from "@tailor-platform/tailor-proto/function_resource_pb";
import * as path from "pathe";
import { afterEach, aroundEach, describe, test, expect, vi } from "vitest";
import { logsCommand } from "#/cli/commands/function/logs";
import {
  captureStderr,
  captureStdout,
  captureStdoutStream,
} from "#/cli/test-helpers/capture-output";
import { fakeCliDeps, type FakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { freezeDate, neverAnswers } from "#/cli/test-helpers/deadline-read";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest, testWorkspaceId } from "#/cli/test-helpers/platform-login";
import { createRunId, functionRunResourceName } from "#/cli/workflow/workflow-run-labels";
import {
  composeExecutionErrorString,
  downloadScriptForMapping,
  bundleDirFor,
  formatExecutionError,
} from "./logs";
import type {
  FunctionExecution,
  FunctionExecutionSummary,
} from "@tailor-platform/tailor-proto/function_resource_pb";

interface MakeDownloadClientMetadata {
  updatedAt: Date;
}

function makeDownloadClient(chunks: Uint8Array[], metadata?: MakeDownloadClientMetadata) {
  return mockOperatorClient({
    async *downloadFunctionRegistryScript() {
      yield {
        payload: {
          case: "metadata" as const,
          value: metadata ? { function: { updatedAt: timestampFromDate(metadata.updatedAt) } } : {},
        },
      };
      for (const c of chunks) {
        yield { payload: { case: "chunk" as const, value: c } };
      }
    },
  });
}

function makeInlineSourcemapBundle(sourcemap: object, code: string): string {
  const json = JSON.stringify(sourcemap);
  const base64 = Buffer.from(json).toString("base64");
  return `${code}\n//# sourceMappingURL=data:application/json;charset=utf-8;base64,${base64}`;
}

describe("composeExecutionErrorString", () => {
  test("returns 'Name: message' when stackTrace is empty", () => {
    const result = composeExecutionErrorString({
      name: "Error",
      message: "boom",
      stackTrace: "",
    });
    expect(result).toBe("Error: boom");
  });

  test("uses stackTrace as-is when it already starts with the message line", () => {
    const stackTrace = "Error: boom\n    at fn (file:///b.js:1:1)";
    const result = composeExecutionErrorString({
      name: "Error",
      message: "boom",
      stackTrace,
    });
    expect(result).toBe(stackTrace);
  });

  test("prepends 'Name: message' when stackTrace starts with frame lines", () => {
    const stackTrace = "    at fn (file:///b.js:1:1)\n    at g (file:///b.js:1:2)";
    const result = composeExecutionErrorString({
      name: "TypeError",
      message: "x is undefined",
      stackTrace,
    });
    expect(result).toBe(`TypeError: x is undefined\n${stackTrace}`);
  });

  test("returns only the message when the name is empty", () => {
    const result = composeExecutionErrorString({
      name: "",
      message: "execution aborted due to timeout or cancellation",
      stackTrace: "",
    });
    expect(result).toBe("execution aborted due to timeout or cancellation");
  });

  test("prepends only the message when the name is empty and stackTrace starts with frame lines", () => {
    const stackTrace = "    at fn (file:///b.js:1:1)";
    const result = composeExecutionErrorString({
      name: "",
      message: "boom",
      stackTrace,
    });
    expect(result).toBe(`boom\n${stackTrace}`);
  });

  test("returns only the name when the message is empty", () => {
    const result = composeExecutionErrorString({
      name: "TypeError",
      message: "",
      stackTrace: "",
    });
    expect(result).toBe("TypeError");
  });

  test("returns an empty string when both the name and the message are empty", () => {
    const result = composeExecutionErrorString({
      name: "",
      message: "",
      stackTrace: "",
    });
    expect(result).toBe("");
  });
});

describe("formatExecutionError", () => {
  const sourceContent = [
    'import { createResolver } from "@tailor-platform/sdk";',
    "",
    "function throwError() {",
    '  throw new Error("intentional error");',
    "}",
  ].join("\n");

  function makeRealisticBundle(): string {
    const sourcemap = {
      version: 3,
      sources: ["resolvers/error-test.ts"],
      sourcesContent: [sourceContent],
      names: ["throwError"],
      // output (1,0) -> source 0, line 4 (1-based), col 3 (1-based)
      mappings: "AAGEA",
    };
    return makeInlineSourcemapBundle(
      sourcemap,
      'function M(){throw new Error("intentional error")}M();',
    );
  }

  test("formats with sourcemap when bundled code and stack trace are available", () => {
    const bundledCode = makeRealisticBundle();
    const error = {
      name: "Error",
      message: "intentional error",
      stackTrace:
        "Error: intentional error\n    at throwError (file:///resolvers/error-test.ts:4:3)",
    };

    const result = formatExecutionError(error, bundledCode);
    const plain = stripVTControlCharacters(result);

    expect(plain).toContain("Error: intentional error");
    expect(plain).toContain("resolvers/error-test.ts:4:3");
    expect(plain).toContain('throw new Error("intentional error")');
  });

  test("falls back to plain text when bundled code is null", () => {
    const error = {
      name: "Error",
      message: "boom",
      stackTrace: "Error: boom\n    at fn (file:///b.js:1:1)",
    };

    const result = formatExecutionError(error, null);
    const plain = stripVTControlCharacters(result);

    expect(plain).toContain("Error: boom");
    expect(plain).toContain("at fn (file:///b.js:1:1)");
    // Sourcemap mapping markers must NOT appear
    expect(plain).not.toContain("> 1");
    // Error header must appear exactly once (stackTrace already contains it)
    expect(plain.match(/Error: boom/g)).toHaveLength(1);
  });

  test("fallback does not duplicate header when stackTrace begins with frame lines", () => {
    const error = {
      name: "Error",
      message: "boom",
      stackTrace: "    at fn (file:///b.js:1:1)",
    };

    const result = formatExecutionError(error, null);
    const plain = stripVTControlCharacters(result);

    // Header must be present (synthesized from name/message)
    expect(plain).toContain("Error: boom");
    expect(plain).toContain("at fn (file:///b.js:1:1)");
    expect(plain.match(/Error: boom/g)).toHaveLength(1);
  });

  test("falls back to plain text when stackTrace is empty", () => {
    const bundledCode = makeRealisticBundle();
    const error = {
      name: "ValidationError",
      message: "name is required",
      stackTrace: "",
    };

    const result = formatExecutionError(error, bundledCode);
    const plain = stripVTControlCharacters(result);

    expect(plain).toContain("ValidationError: name is required");
  });

  test("falls back to plain text when bundle has no inline sourcemap", () => {
    const error = {
      name: "Error",
      message: "boom",
      stackTrace: "Error: boom\n    at fn (file:///b.js:1:1)",
    };

    const result = formatExecutionError(error, "// no sourcemap here\nconsole.log('x');");
    const plain = stripVTControlCharacters(result);

    expect(plain).toContain("Error: boom");
    expect(plain).toContain("at fn (file:///b.js:1:1)");
  });

  test("works when stackTrace has only frame lines (no message line)", () => {
    const bundledCode = makeRealisticBundle();
    const error = {
      name: "Error",
      message: "intentional error",
      stackTrace: "    at throwError (file:///resolvers/error-test.ts:4:3)",
    };

    const result = formatExecutionError(error, bundledCode);
    const plain = stripVTControlCharacters(result);

    expect(plain).toContain("Error: intentional error");
    expect(plain).toContain("resolvers/error-test.ts:4:3");
  });
});

describe("formatExecutionError with a deployed bundle", () => {
  // A deployed bundle records `sources` relative to a `dist` folder under the project
  // (`../src/handler.ts`), not relative to the project itself.
  const originalCwd = process.cwd();

  afterEach(() => {
    process.chdir(originalCwd);
  });

  function inProject(files: Record<string, string>): void {
    const projectDir = tempDirForTest("logs-deployed-bundle-");
    for (const [relativePath, content] of Object.entries(files)) {
      const file = path.join(projectDir, relativePath);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    }
    process.chdir(projectDir);
  }

  function deployedBundle(source: string, embedded: string | null): string {
    return makeInlineSourcemapBundle(
      {
        version: 3,
        sources: [source],
        sourcesContent: [embedded],
        names: ["throwError"],
        mappings: "AAGEA",
      },
      'function M(){throw new Error("intentional error")}M();',
    );
  }

  function errorIn(file: string) {
    return {
      name: "Error",
      message: "intentional error",
      stackTrace: `Error: intentional error\n    at throwError (file:///${file}:4:3)`,
    };
  }

  test("shows the snippet of an installed package from the project's node_modules", () => {
    inProject({
      "node_modules/lib/index.js": [
        "function inner() {",
        "  const a = 1;",
        "  const b = 2;",
        '  throw new Error("thrown inside the installed package");',
        "}",
      ].join("\n"),
    });

    const plain = stripVTControlCharacters(
      formatExecutionError(
        errorIn("node_modules/lib/index.js"),
        deployedBundle("../node_modules/lib/index.js", null),
      ),
    );

    expect(plain).toContain('throw new Error("thrown inside the installed package")');
  });

  test("shows a path inside the project without a leading ../", () => {
    inProject({});

    const plain = stripVTControlCharacters(
      formatExecutionError(
        errorIn("src/handler.ts"),
        deployedBundle("../src/handler.ts", "line 1\nline 2\nline 3\nline 4"),
      ),
    );

    expect(plain).toContain("./src/handler.ts:4:3");
    expect(plain).not.toContain("../src/handler.ts");
  });

  test("resolves a bundle whose sources are relative to the project from the project itself", () => {
    inProject({});

    const plain = stripVTControlCharacters(
      formatExecutionError(
        errorIn("src/handler.ts"),
        deployedBundle("src/handler.ts", "line 1\nline 2\nline 3\nline 4"),
        process.cwd(),
      ),
    );

    expect(plain).toContain("./src/handler.ts:4:3");
    expect(plain).not.toContain("dist");
  });
});

describe("bundleDirFor", () => {
  test("is the project for the function `function run --async` registers, whose bundle is project-relative", () => {
    const name = functionRunResourceName(createRunId(new Date(), "c0a100"));
    expect(bundleDirFor(name)).toBe(process.cwd());
  });

  test("is the dist folder for any other script, whose deployed bundle is dist-relative", () => {
    expect(bundleDirFor("tmp-fn-cleanup")).toBe(path.join(process.cwd(), "dist"));
    expect(bundleDirFor("my-resolver.run.body.js")).toBe(path.join(process.cwd(), "dist"));
  });
});

describe("downloadScriptForMapping", () => {
  test("returns null when scriptName does not map to a registry entry (test-run)", async () => {
    const client = makeDownloadClient([]);

    const result = await downloadScriptForMapping({
      client,
      workspaceId: "ws-1",
      scriptName: "test-run--throwError.js",
      executionType: FunctionExecution_Type.STANDARD,
      executionContentHash: "abc123",
    });

    expect(result).toBeNull();
    expect(client.downloadFunctionRegistryScript).not.toHaveBeenCalled();
  });

  describe("with pinned download (executionContentHash present)", () => {
    test("passes executionContentHash to the RPC and returns the pinned bundle", async () => {
      const client = makeDownloadClient([new TextEncoder().encode("pinned-code")]);

      const result = await downloadScriptForMapping({
        client,
        workspaceId: "ws-1",
        scriptName: "my-resolver.throwError.body.js",
        executionType: FunctionExecution_Type.STANDARD,
        executionContentHash: "abc123",
      });

      expect(result).toBe("pinned-code");
      expect(client.downloadFunctionRegistryScript).toHaveBeenCalledWith({
        workspaceId: "ws-1",
        name: "resolver--my-resolver--throwError",
        contentHash: "abc123",
      });
    });

    test("returns code even when registry was redeployed after the execution", async () => {
      // Pinning by contentHash asks the server for the exact bundle that
      // ran, so a newer registry updatedAt does not affect the result.
      const client = makeDownloadClient([new TextEncoder().encode("pinned-code")], {
        updatedAt: new Date("2024-03-01T00:00:00Z"),
      });

      const result = await downloadScriptForMapping({
        client,
        workspaceId: "ws-1",
        scriptName: "my-resolver.throwError.body.js",
        executionType: FunctionExecution_Type.STANDARD,
        executionContentHash: "abc123",
      });

      expect(result).toBe("pinned-code");
    });

    test("downloads workflow job script whose name contains dots under JOB type", async () => {
      const client = makeDownloadClient([new TextEncoder().encode("job-code")]);

      const result = await downloadScriptForMapping({
        client,
        workspaceId: "ws-1",
        scriptName: "billing.retry.v2",
        executionType: FunctionExecution_Type.JOB,
        executionContentHash: "deadbeef",
      });

      expect(result).toBe("job-code");
      expect(client.downloadFunctionRegistryScript).toHaveBeenCalledWith({
        workspaceId: "ws-1",
        name: "workflow--billing.retry.v2",
        contentHash: "deadbeef",
      });
    });

    test("returns null when the pinned download yields no chunks", async () => {
      const client = makeDownloadClient([]);

      const result = await downloadScriptForMapping({
        client,
        workspaceId: "ws-1",
        scriptName: "my-resolver.throwError.body.js",
        executionType: FunctionExecution_Type.STANDARD,
        executionContentHash: "abc123",
      });

      expect(result).toBeNull();
    });
  });

  describe("without executionContentHash", () => {
    test("skips mapping without downloading the current registry script", async () => {
      const client = makeDownloadClient([new TextEncoder().encode("code")]);

      const result = await downloadScriptForMapping({
        client,
        workspaceId: "ws-1",
        scriptName: "my-resolver.throwError.body.js",
        executionType: FunctionExecution_Type.STANDARD,
        executionContentHash: "",
      });

      expect(result).toBeNull();
      expect(client.downloadFunctionRegistryScript).not.toHaveBeenCalled();
    });
  });
});

function logEntry(
  message: string,
  severity: FunctionLogSeverity,
  at: string,
  source = FunctionLogSource.USER,
) {
  return create(FunctionLogEntrySchema, {
    message,
    severity,
    timestamp: timestampFromDate(new Date(at)),
    source,
  });
}

function functionExecution(
  overrides: MessageInitShape<typeof FunctionExecutionSchema>,
): FunctionExecution {
  return create(FunctionExecutionSchema, {
    id: "exec-1",
    scriptName: "workflow--billing.main",
    status: FunctionExecution_Status.SUCCESS,
    type: FunctionExecution_Type.JOB,
    ...overrides,
  });
}

function mockClient(responses: FunctionExecution[]) {
  const client = mockOperatorClient({ getFunctionExecution: {} });
  for (const execution of responses) {
    client.getFunctionExecution.mockResolvedValueOnce({ execution });
  }
  return {
    getFunctionExecution: client.getFunctionExecution,
    deps: fakeCliDeps({ client }),
  };
}

describe("logs command detail output", () => {
  const entries = [
    logEntry("starting", FunctionLogSeverity.INFO, "2026-09-05T00:00:00.000Z"),
    logEntry("careful", FunctionLogSeverity.WARNING, "2026-09-05T00:00:01.000Z"),
  ];
  const platformNotice = logEntry(
    "runs close to the limit",
    FunctionLogSeverity.WARNING,
    "2026-09-05T00:00:02.000Z",
    FunctionLogSource.PLATFORM,
  );

  aroundEach(async (runTest) => {
    platformLoginForTest({ workspaceId: testWorkspaceId });
    vi.clearAllMocks();
    await runTest();
  });

  test("--json includes structured log entries", async () => {
    using stdout = captureStdout();
    using _stderr = captureStderr();
    using _json = jsonMode();
    const { deps } = mockClient([
      functionExecution({
        logEntries: [{ ...entries[0]!, message: "starting\n    continued\n" }, entries[1]!],
        result: '{"ok":true}',
      }),
    ]);

    await runCommand(logsCommand, ["exec-1"], { deps });

    expect(JSON.parse(stdout.output)).toMatchObject({
      id: "exec-1",
      status: "SUCCESS",
      logs: "starting\n    continued\n\ncareful",
      logEntries: [
        {
          message: "starting\n    continued\n",
          severity: "INFO",
          timestamp: "2026-09-05T00:00:00.000Z",
        },
        { message: "careful", severity: "WARNING", timestamp: "2026-09-05T00:00:01.000Z" },
      ],
    });
  });

  test("--json reports the source of each entry and whether the Platform wrote any", async () => {
    using stdout = captureStdout();
    using _stderr = captureStderr();
    using _json = jsonMode();
    const { deps } = mockClient([
      functionExecution({
        logEntries: [entries[0]!, platformNotice],
        hasPlatformLogs: true,
      }),
    ]);

    await runCommand(logsCommand, ["exec-1"], { deps });

    expect(JSON.parse(stdout.output)).toMatchObject({
      hasPlatformLogs: true,
      logEntries: [
        { message: "starting", source: "USER" },
        { message: "runs close to the limit", source: "PLATFORM" },
      ],
    });
  });

  test("marks entries the Platform wrote apart from the function's own output", async () => {
    using _stdout = captureStdout();
    using stderr = captureStderr();
    const { deps } = mockClient([functionExecution({ logEntries: [entries[1]!, platformNotice] })]);

    await runCommand(logsCommand, ["exec-1"], { deps });

    const plain = stripVTControlCharacters(stderr.output);
    expect(plain).toContain("2026-09-05T00:00:01.000Z [WARNING] careful");
    expect(plain).toContain(
      "2026-09-05T00:00:02.000Z [WARNING] [PLATFORM] runs close to the limit",
    );
  });

  test("prints each structured entry once", async () => {
    using _stdout = captureStdout();
    using stderr = captureStderr();
    const { deps } = mockClient([
      functionExecution({
        logEntries: [{ ...entries[0]!, message: "starting\n\n    continued\n" }, entries[1]!],
      }),
    ]);

    await runCommand(logsCommand, ["exec-1"], { deps });

    const plain = stripVTControlCharacters(stderr.output);
    expect(plain).toContain(
      "  2026-09-05T00:00:00.000Z [INFO] starting\n  \n      continued\n  \n",
    );
    expect(plain).toContain("2026-09-05T00:00:01.000Z [WARNING] careful");
    expect(plain.match(/starting/g)).toHaveLength(1);
    expect(plain.match(/continued/g)).toHaveLength(1);
  });

  test("--json reports the error kind next to a consistent error object", async () => {
    using stdout = captureStdout();
    using _stderr = captureStderr();
    using _json = jsonMode();
    const error = {
      name: "TypeError",
      message: "x is undefined",
      stackTrace: "TypeError: x is undefined\n    at main (file:///bundle.js:1:1)",
    };
    const { deps } = mockClient([
      functionExecution({
        status: FunctionExecution_Status.FAILED,
        errorKind: FunctionErrorKind.USER_RUNTIME,
        error,
      }),
    ]);

    await runCommand(logsCommand, ["exec-1"], { deps });

    const parsed = JSON.parse(stdout.output);
    expect(parsed).toMatchObject({
      status: "FAILED",
      errorKind: "USER_RUNTIME",
      errorName: error.name,
      errorMessage: error.message,
      error,
    });
  });

  test("shows the error kind in the summary", async () => {
    using stdout = captureStdoutStream();
    using _stderr = captureStderr();
    const { deps } = mockClient([
      functionExecution({
        status: FunctionExecution_Status.FAILED,
        errorKind: FunctionErrorKind.PLATFORM,
      }),
    ]);

    await runCommand(logsCommand, ["exec-1"], { deps });

    expect(stripVTControlCharacters(stdout.output)).toMatch(/errorKind\s*│\s*PLATFORM/);
  });

  test("shows a nameless error as its message alone", async () => {
    using _stdout = captureStdoutStream();
    using stderr = captureStderr();
    const { deps } = mockClient([
      functionExecution({
        status: FunctionExecution_Status.FAILED,
        errorKind: FunctionErrorKind.PLATFORM,
        error: { message: "execution aborted due to timeout or cancellation" },
      }),
    ]);

    await runCommand(logsCommand, ["exec-1"], { deps });

    expect(stripVTControlCharacters(stderr.output)).toContain(
      "Error:\n  execution aborted due to timeout or cancellation\n",
    );
  });

  test("omits the logs section when no entries are available", async () => {
    using _stdout = captureStdout();
    using stderr = captureStderr();
    const { deps } = mockClient([functionExecution({})]);

    await runCommand(logsCommand, ["exec-1"], { deps });

    expect(stripVTControlCharacters(stderr.output)).not.toContain("Logs:");
  });

  test("--follow prints each entry once as it arrives and stops at a terminal status", async () => {
    using _stdout = captureStdout();
    using stderr = captureStderr();
    const first = logEntry("one", FunctionLogSeverity.LOG, "2026-09-05T00:00:00.000Z");
    const second = logEntry(
      "two\n\n    at main (main.ts:1:1)\n",
      FunctionLogSeverity.LOG,
      "2026-09-05T00:00:01.000Z",
    );
    const multilinePlatformNotice = {
      ...platformNotice,
      message: "runs close to the limit\nmove long work elsewhere",
    };
    const third = logEntry("three", FunctionLogSeverity.ERROR, "2026-09-05T00:00:02.000Z");
    const { getFunctionExecution, deps } = mockClient([
      functionExecution({ status: FunctionExecution_Status.RUNNING, logEntries: [first] }),
      functionExecution({
        status: FunctionExecution_Status.RUNNING,
        logEntries: [first, second, multilinePlatformNotice],
      }),
      functionExecution({
        status: FunctionExecution_Status.FAILED,
        logEntries: [first, second, multilinePlatformNotice, third],
        error: { name: "Error", message: "boom", stackTrace: "" },
      }),
    ]);

    await runCommand(logsCommand, ["exec-1", "--follow", "--interval", "1ms"], { deps });

    const plain = stripVTControlCharacters(stderr.output);
    expect(getFunctionExecution).toHaveBeenCalledTimes(3);
    expect(plain.indexOf("[LOG] one")).toBeLessThan(plain.indexOf("[LOG] two"));
    expect(plain.indexOf("[LOG] two")).toBeLessThan(
      plain.indexOf("[WARNING] [PLATFORM] runs close to the limit"),
    );
    expect(plain.indexOf("[PLATFORM] runs close to the limit")).toBeLessThan(
      plain.indexOf("[ERROR] three"),
    );
    expect(plain.match(/\[LOG\] one/g)).toHaveLength(1);
    expect(plain.match(/\[LOG\] two/g)).toHaveLength(1);
    expect(plain).toContain(
      "  2026-09-05T00:00:01.000Z [LOG] two\n  \n      at main (main.ts:1:1)\n  \n",
    );
    expect(plain).toContain(
      "  2026-09-05T00:00:02.000Z [WARNING] [PLATFORM] runs close to the limit\n  [PLATFORM] move long work elsewhere\n",
    );
    expect(plain.match(/at main/g)).toHaveLength(1);
    expect(plain.match(/move long work elsewhere/g)).toHaveLength(1);
    expect(plain.indexOf("[ERROR] three")).toBeLessThan(plain.indexOf("Status: FAILED"));
    expect(plain).toContain("Error: boom");
  });

  test("--follow reprints the summary with the final status after following", async () => {
    using _stdout = captureStdout();
    using _stderr = captureStderr();
    const writes: string[] = [];
    const stdoutWrite = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      writes.push(String(chunk));
      return true;
    });
    try {
      const { deps } = mockClient([
        functionExecution({ status: FunctionExecution_Status.RUNNING }),
        functionExecution({ status: FunctionExecution_Status.SUCCESS }),
      ]);

      await runCommand(logsCommand, ["exec-1", "--follow", "--interval", "1ms"], { deps });
    } finally {
      stdoutWrite.mockRestore();
    }

    const tables = writes
      .map(stripVTControlCharacters)
      .filter((chunk) => chunk.includes("scriptName"));
    expect(tables).toHaveLength(2);
    expect(tables[0]).toContain("RUNNING");
    expect(tables[1]).toContain("SUCCESS");
  });

  test("--follow --timeout stops with an error when the execution does not finish", async () => {
    using _stdout = captureStdout();
    using _stderr = captureStderr();
    const client = mockOperatorClient({
      getFunctionExecution: {
        execution: functionExecution({ status: FunctionExecution_Status.RUNNING }),
      },
    });
    const deps = fakeCliDeps({ client });

    const result = await runCommand(
      logsCommand,
      ["exec-1", "--follow", "--interval", "1ms", "--timeout", "20ms"],
      { deps },
    );

    expect(result.success).toBe(false);
    expect(result.error?.message).toContain("Timed out");
    expect(result.error?.message).toContain("RUNNING");
    expect(client.getFunctionExecution).toHaveBeenCalledWith(
      { workspaceId: testWorkspaceId, executionId: "exec-1" },
      { signal: expect.any(AbortSignal) },
    );
  });

  test("--follow --timeout aborts a poll request that never answers, even before the clock reaches the deadline", async () => {
    using _stdout = captureStdout();
    using _stderr = captureStderr();
    freezeDate();
    const client = mockOperatorClient({
      getFunctionExecution: (_request, options) => neverAnswers(options?.signal),
    });
    client.getFunctionExecution.mockResolvedValueOnce({
      execution: functionExecution({ status: FunctionExecution_Status.RUNNING }),
    });
    const deps = fakeCliDeps({ client });

    const result = await runCommand(
      logsCommand,
      ["exec-1", "--follow", "--interval", "1ms", "--timeout", "30ms"],
      { deps },
    );

    expect(result.error).toMatchObject({ code: "FUNCTION_EXECUTION_TIMEOUT" });
    expect(result.error?.message).toContain("RUNNING");
  });

  test("--follow retries transient poll errors and reports them even in JSON mode", async () => {
    using stdout = captureStdout();
    using stderr = captureStderr();
    using _json = jsonMode();
    const client = mockOperatorClient({ getFunctionExecution: {} });
    client.getFunctionExecution
      .mockResolvedValueOnce({
        execution: functionExecution({
          status: FunctionExecution_Status.RUNNING,
          logEntries: [entries[0]!],
        }),
      })
      .mockRejectedValueOnce(new ConnectError("try later", Code.Unavailable))
      .mockResolvedValueOnce({
        execution: functionExecution({
          status: FunctionExecution_Status.SUCCESS,
          logEntries: entries,
        }),
      });
    const deps = fakeCliDeps({ client });

    const result = await runCommand(logsCommand, ["exec-1", "--follow", "--interval", "1ms"], {
      deps,
    });

    expect(result.success).toBe(true);
    expect(client.getFunctionExecution).toHaveBeenCalledTimes(3);
    expect(stripVTControlCharacters(stderr.output)).toContain("Retrying function execution poll");
    expect(JSON.parse(stdout.output).logEntries).toHaveLength(2);
  });

  test.each([[[]], [["--follow"]]])(
    "fails with the documented code when the Platform does not find the execution (%j)",
    async (flags) => {
      using _stdout = captureStdout();
      using _stderr = captureStderr();
      const client = mockOperatorClient({
        getFunctionExecution: () =>
          Promise.reject(new ConnectError("execution not found", Code.NotFound)),
      });

      const result = await runCommand(logsCommand, ["exec-1", ...flags], {
        deps: fakeCliDeps({ client }),
      });

      expect(result.error).toMatchObject({
        code: "FUNCTION_EXECUTION_NOT_FOUND",
        message: "Function execution 'exec-1' not found.",
        context: { executionId: "exec-1" },
      });
    },
  );

  test("--follow stops on a non-retryable poll error", async () => {
    using _stdout = captureStdout();
    using _stderr = captureStderr();
    const client = mockOperatorClient({ getFunctionExecution: {} });
    client.getFunctionExecution
      .mockResolvedValueOnce({
        execution: functionExecution({ status: FunctionExecution_Status.RUNNING }),
      })
      .mockRejectedValueOnce(new ConnectError("denied", Code.PermissionDenied));
    const deps = fakeCliDeps({ client });

    const result = await runCommand(logsCommand, ["exec-1", "--follow", "--interval", "1ms"], {
      deps,
    });

    expect(result.success).toBe(false);
    expect(result.error?.message).toContain("denied");
    expect(client.getFunctionExecution).toHaveBeenCalledTimes(2);
  });

  test("--follow with --json emits the final execution once", async () => {
    using stdout = captureStdout();
    using _stderr = captureStderr();
    using _json = jsonMode();
    const { getFunctionExecution, deps } = mockClient([
      functionExecution({ status: FunctionExecution_Status.RUNNING, logEntries: [entries[0]!] }),
      functionExecution({ status: FunctionExecution_Status.SUCCESS, logEntries: entries }),
    ]);

    await runCommand(logsCommand, ["exec-1", "--follow", "--interval", "1ms"], { deps });

    expect(getFunctionExecution).toHaveBeenCalledTimes(2);
    const parsed = JSON.parse(stdout.output);
    expect(parsed.status).toBe("SUCCESS");
    expect(parsed.logEntries).toHaveLength(2);
  });

  const everySeverity = [
    logEntry("from unspecified", FunctionLogSeverity.UNSPECIFIED, "2026-09-05T00:00:00.000Z"),
    logEntry("from console.log", FunctionLogSeverity.LOG, "2026-09-05T00:00:01.000Z"),
    logEntry("from debug", FunctionLogSeverity.DEBUG, "2026-09-05T00:00:02.000Z"),
    logEntry("from info", FunctionLogSeverity.INFO, "2026-09-05T00:00:03.000Z"),
    logEntry("from warn", FunctionLogSeverity.WARNING, "2026-09-05T00:00:04.000Z"),
    logEntry("from error", FunctionLogSeverity.ERROR, "2026-09-05T00:00:05.000Z"),
    logEntry("from a newer level", 60 as FunctionLogSeverity, "2026-09-05T00:00:06.000Z"),
  ];

  test.each([
    ["debug", ["console.log", "debug", "info", "warn", "error", "a newer level"]],
    ["info", ["info", "warn", "error", "a newer level"]],
    ["warning", ["warn", "error", "a newer level"]],
    ["error", ["error", "a newer level"]],
  ])("--severity %s keeps the entries at that level or higher", async (severity, kept) => {
    using stdout = captureStdout();
    using _stderr = captureStderr();
    using _json = jsonMode();
    const { deps } = mockClient([functionExecution({ logEntries: everySeverity })]);

    await runCommand(logsCommand, ["exec-1", "--severity", severity], { deps });

    const parsed = JSON.parse(stdout.output);
    const messages = kept.map((name) => `from ${name}`);
    expect(parsed.logEntries.map((entry: { message: string }) => entry.message)).toEqual(messages);
    expect(parsed.logs).toBe(messages.join("\n"));
  });

  test("--severity drops the lower lines from the Logs section", async () => {
    using _stdout = captureStdout();
    using stderr = captureStderr();
    const { deps } = mockClient([functionExecution({ logEntries: everySeverity })]);

    await runCommand(logsCommand, ["exec-1", "--severity", "warning"], { deps });

    const plain = stripVTControlCharacters(stderr.output);
    expect(plain).toContain("[WARNING] from warn");
    expect(plain).toContain("[ERROR] from error");
    expect(plain).toContain("[UNSPECIFIED] from a newer level");
    expect(plain).not.toContain("from unspecified");
    expect(plain).not.toContain("from info");
    expect(plain).not.toContain("from console.log");
  });

  test("--severity omits the Logs section when no entry is high enough", async () => {
    using _stdout = captureStdout();
    using stderr = captureStderr();
    const { deps } = mockClient([functionExecution({ logEntries: [entries[0]!] })]);

    await runCommand(logsCommand, ["exec-1", "--severity", "error"], { deps });

    expect(stripVTControlCharacters(stderr.output)).not.toContain("Logs:");
  });

  test("--follow --severity prints the Logs heading only once a line is high enough", async () => {
    using _stdout = captureStdout();
    using stderr = captureStderr();
    const low = logEntry("quiet", FunctionLogSeverity.INFO, "2026-09-05T00:00:00.000Z");
    const high = logEntry("high", FunctionLogSeverity.WARNING, "2026-09-05T00:00:01.000Z");
    const later = logEntry("later", FunctionLogSeverity.ERROR, "2026-09-05T00:00:02.000Z");
    const { deps } = mockClient([
      functionExecution({ status: FunctionExecution_Status.RUNNING, logEntries: [low] }),
      functionExecution({ status: FunctionExecution_Status.RUNNING, logEntries: [low, high] }),
      functionExecution({
        status: FunctionExecution_Status.SUCCESS,
        logEntries: [low, high, later],
      }),
    ]);

    await runCommand(
      logsCommand,
      ["exec-1", "--follow", "--interval", "1ms", "--severity", "warning"],
      {
        deps,
      },
    );

    const plain = stripVTControlCharacters(stderr.output);
    expect(plain.match(/Logs:/g)).toHaveLength(1);
    expect(plain.match(/\[WARNING\] high/g)).toHaveLength(1);
    expect(plain.match(/\[ERROR\] later/g)).toHaveLength(1);
    expect(plain).not.toContain("quiet");
  });

  test("--follow --severity prints no Logs heading when no line is high enough", async () => {
    using _stdout = captureStdout();
    using stderr = captureStderr();
    const low = logEntry("quiet", FunctionLogSeverity.INFO, "2026-09-05T00:00:00.000Z");
    const { deps } = mockClient([
      functionExecution({ status: FunctionExecution_Status.RUNNING, logEntries: [low] }),
      functionExecution({ status: FunctionExecution_Status.SUCCESS, logEntries: [low] }),
    ]);

    await runCommand(
      logsCommand,
      ["exec-1", "--follow", "--interval", "1ms", "--severity", "error"],
      { deps },
    );

    expect(stripVTControlCharacters(stderr.output)).not.toContain("Logs:");
  });

  test("--severity requires an execution id", async () => {
    using _stdout = captureStdout();
    using _stderr = captureStderr();
    const { getFunctionExecution } = mockClient([]);

    const result = await runCommand(logsCommand, ["--severity", "warning"]);

    expect(result.success).toBe(false);
    expect(result.error?.message).toContain("--severity requires an execution ID");
    expect(getFunctionExecution).not.toHaveBeenCalled();
  });

  test("--follow requires an execution id", async () => {
    using _stdout = captureStdout();
    using _stderr = captureStderr();
    const { getFunctionExecution } = mockClient([]);

    const result = await runCommand(logsCommand, ["--follow"]);

    expect(result.success).toBe(false);
    expect(result.error?.message).toContain("--follow requires an execution ID");
    expect(getFunctionExecution).not.toHaveBeenCalled();
  });

  test.each([
    [
      "the longest --timeout a timer can count with --follow",
      ["--follow", "--timeout", "2147483647ms"],
    ],
    [
      "a --timeout a timer cannot count without --follow, which ignores it",
      ["--timeout", "2147483648ms"],
    ],
  ])("accepts %s", async (_case, options) => {
    using _stdout = captureStdout();
    using _stderr = captureStderr();
    using _json = jsonMode();
    const { deps } = mockClient([functionExecution({ status: FunctionExecution_Status.SUCCESS })]);

    const result = await runCommand(logsCommand, ["exec-1", ...options], { deps });

    expect(result.success).toBe(true);
  });

  test("--follow refuses a --timeout a timer cannot count, before reading the execution", async () => {
    using _stdout = captureStdout();
    using _stderr = captureStderr();
    const { getFunctionExecution, deps } = mockClient([]);

    const result = await runCommand(
      logsCommand,
      ["exec-1", "--follow", "--timeout", "2147483648ms"],
      { deps },
    );

    expect(result.error).toMatchObject({
      code: "FUNCTION_LOGS_OPTIONS_INVALID",
      message: "--timeout must not exceed 2147483647 ms (about 24 days).",
      suggestion: "Use a shorter --timeout, or omit it to follow without a limit.",
      command: "function logs",
    });
    expect(getFunctionExecution).not.toHaveBeenCalled();
  });
});

describe("logs command list output", () => {
  aroundEach(async (runTest) => {
    platformLoginForTest({ workspaceId: testWorkspaceId });
    vi.clearAllMocks();
    await runTest();
  });

  function listedExecution(
    overrides: MessageInitShape<typeof FunctionExecutionSummarySchema>,
  ): FunctionExecutionSummary {
    return create(FunctionExecutionSummarySchema, {
      id: "exec-1",
      scriptName: "workflow--billing.main",
      status: FunctionExecution_Status.SUCCESS,
      type: FunctionExecution_Type.JOB,
      ...overrides,
    });
  }

  test("--json lists the default 50 executions and reports that more exist", async () => {
    using stdout = captureStdout();
    using stderr = captureStderr();
    using _json = jsonMode();
    const deps = fakeCliDeps({
      client: mockOperatorClient({
        listFunctionExecutions: async (request) => ({
          executions: Array.from({ length: request.pageSize ?? 0 }, (_, index) =>
            listedExecution({ id: `exec-${index}` }),
          ),
          nextPageToken: "more",
        }),
      }),
    });

    const result = await runCommand(logsCommand, [], { deps });

    expect(result.success).toBe(true);
    expect(JSON.parse(stdout.output)).toHaveLength(50);
    expect(stripVTControlCharacters(stderr.output)).toContain(
      "More results exist beyond --limit 50. Raise --limit to see more.",
    );
  });

  function mockList(executions: FunctionExecutionSummary[]): FakeCliDeps {
    return fakeCliDeps({
      client: mockOperatorClient({
        listFunctionExecutions: async () => ({ executions, nextPageToken: "" }),
      }),
    });
  }

  test("--json reports the error kind, name, and message of each execution", async () => {
    using stdout = captureStdout();
    using _stderr = captureStderr();
    using _json = jsonMode();
    const deps = mockList([
      listedExecution({ id: "exec-ok", errorKind: FunctionErrorKind.NONE, hasPlatformLogs: true }),
      listedExecution({
        id: "exec-user",
        status: FunctionExecution_Status.FAILED,
        errorKind: FunctionErrorKind.USER_RUNTIME,
        error: { name: "TypeError", message: "x is undefined" },
      }),
      listedExecution({
        id: "exec-syntax",
        status: FunctionExecution_Status.FAILED,
        errorKind: FunctionErrorKind.USER_NON_RUNTIME,
        error: { name: "SyntaxError", message: "Unexpected token '}'" },
      }),
      listedExecution({
        id: "exec-timeout",
        status: FunctionExecution_Status.FAILED,
        errorKind: FunctionErrorKind.PLATFORM,
        error: { message: "execution aborted due to timeout or cancellation" },
      }),
      listedExecution({ id: "exec-unrecorded", status: FunctionExecution_Status.FAILED }),
      listedExecution({ id: "exec-newer-kind", errorKind: 99 as FunctionErrorKind }),
    ]);

    await runCommand(logsCommand, [], { deps });

    const common = {
      scriptName: "workflow--billing.main",
      type: "JOB",
      startedAt: null,
      finishedAt: null,
    };
    expect(JSON.parse(stdout.output)).toEqual([
      {
        ...common,
        id: "exec-ok",
        status: "SUCCESS",
        errorKind: "NONE",
        errorName: null,
        errorMessage: null,
        hasPlatformLogs: true,
      },
      {
        ...common,
        id: "exec-user",
        status: "FAILED",
        errorKind: "USER_RUNTIME",
        errorName: "TypeError",
        errorMessage: "x is undefined",
        hasPlatformLogs: false,
      },
      {
        ...common,
        id: "exec-syntax",
        status: "FAILED",
        errorKind: "USER_NON_RUNTIME",
        errorName: "SyntaxError",
        errorMessage: "Unexpected token '}'",
        hasPlatformLogs: false,
      },
      {
        ...common,
        id: "exec-timeout",
        status: "FAILED",
        errorKind: "PLATFORM",
        errorName: null,
        errorMessage: "execution aborted due to timeout or cancellation",
        hasPlatformLogs: false,
      },
      {
        ...common,
        id: "exec-unrecorded",
        status: "FAILED",
        errorKind: "UNSPECIFIED",
        errorName: null,
        errorMessage: null,
        hasPlatformLogs: false,
      },
      {
        ...common,
        id: "exec-newer-kind",
        status: "SUCCESS",
        errorKind: "UNSPECIFIED",
        errorName: null,
        errorMessage: null,
        hasPlatformLogs: false,
      },
    ]);
  });

  test("shows the error kind and name in the table and leaves the message to --json", async () => {
    using stdout = captureStdoutStream();
    using _stderr = captureStderr();
    const deps = mockList([
      listedExecution({
        status: FunctionExecution_Status.FAILED,
        errorKind: FunctionErrorKind.USER_RUNTIME,
        error: { name: "TypeError", message: "x is undefined" },
      }),
    ]);

    await runCommand(logsCommand, [], { deps });

    const plain = stripVTControlCharacters(stdout.output);
    expect(plain).toContain("errorKind");
    expect(plain).toContain("USER_RUNTIME");
    expect(plain).toContain("TypeError");
    expect(plain).not.toContain("errorMessage");
    expect(plain).not.toContain("x is undefined");
  });

  test("flags executions with Platform logs without marking the others as having none", async () => {
    using stdout = captureStdoutStream();
    using _stderr = captureStderr();
    const deps = mockList([
      listedExecution({ id: "exec-flagged", hasPlatformLogs: true }),
      listedExecution({ id: "exec-unflagged" }),
    ]);

    await runCommand(logsCommand, [], { deps });

    const rows = stripVTControlCharacters(stdout.output).split("\n");
    expect(rows.find((row) => row.includes("scriptName"))).toContain("hasPlatformLogs");
    expect(rows.find((row) => row.includes("exec-flagged"))).toMatch(/│\s*yes\s*│/);
    expect(rows.find((row) => row.includes("exec-unflagged"))).not.toMatch(/yes|no|false/);
  });

  test("leaves the Platform logs column out when no execution is flagged", async () => {
    using stdout = captureStdoutStream();
    using _stderr = captureStderr();
    const deps = mockList([listedExecution({ id: "exec-unflagged" })]);

    await runCommand(logsCommand, [], { deps });

    expect(stripVTControlCharacters(stdout.output)).not.toContain("hasPlatformLogs");
  });
});
