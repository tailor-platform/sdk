import { EventEmitter, getEventListeners } from "node:events";
import * as fs from "node:fs";
import { stripVTControlCharacters } from "node:util";
import { Code, ConnectError } from "@connectrpc/connect";
import * as path from "pathe";
import { aroundEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { watch } from "zygiella";
import { beginUserModuleRun } from "#/cli/config/user-modules";
import { CLIError } from "#/cli/errors/errors";
import { syntaxInvalidError } from "#/cli/errors/validation-errors";
import { reportWarning } from "#/cli/errors/warnings";
import { executeScriptReportingStart } from "#/cli/function/script-executor";
import { captureStderr, captureStdoutStream } from "#/cli/test-helpers/capture-output";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { tempCwd } from "#/cli/test-helpers/temp-cwd";
import { assertDefined } from "#/utils/assert";
import { bundleForRun } from "./bundle";
import { detectFunctionType } from "./detect";
import {
  startFunctionRunWatch,
  type FunctionRunWatch,
  type FunctionRunWatchEvent,
  type FunctionRunWatchOptions,
} from "./watch";
import type { FunctionRunTarget } from "./run-function";
import type * as Zygiella from "zygiella";

vi.mock("zygiella", () => ({ watch: vi.fn() }));
vi.mock("#/cli/function/script-executor", () => ({ executeScriptReportingStart: vi.fn() }));
vi.mock("#/cli/config/user-modules", () => ({ beginUserModuleRun: vi.fn() }));
vi.mock("./detect", () => ({ detectFunctionType: vi.fn() }));
vi.mock("./bundle", () => ({ bundleForRun: vi.fn() }));

class FakeWatcher extends EventEmitter {
  readonly add = vi.fn();
  readonly unwatch = vi.fn();
  readonly close = vi.fn(async () => {
    this.removeAllListeners();
  });
}

const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

const TIMESTAMP = String.raw`\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}`;

const settle = (ms = 200) => new Promise((resolve) => setTimeout(resolve, ms));

describe("startFunctionRunWatch", () => {
  let cwd: string;
  let fnPath: string;
  let watcher: FakeWatcher;
  let running: FunctionRunWatch | undefined;

  aroundEach(async (runTest) => {
    using tmp = tempCwd("function-run-watch-");
    cwd = tmp.dir;
    fnPath = path.join(cwd, "fn.ts");
    fs.writeFileSync(fnPath, "export default async () => ({});\n");
    watcher = new FakeWatcher();
    vi.mocked(watch)
      .mockReset()
      .mockImplementation(() => {
        setImmediate(() => watcher.emit("ready"));
        return watcher as never;
      });
    vi.mocked(beginUserModuleRun).mockReset();
    vi.mocked(detectFunctionType).mockReset().mockResolvedValue({ type: "plain", name: "fn" });
    vi.mocked(bundleForRun)
      .mockReset()
      .mockResolvedValue({
        bundledCode: "code",
        scriptName: "test-run--fn.js",
        sourceFiles: [fnPath],
      });
    let executions = 0;
    vi.mocked(executeScriptReportingStart)
      .mockReset()
      .mockImplementation(async (options) => {
        executions += 1;
        options.onStart?.(`exec-${executions}`);
        return { success: true, logs: "", result: '{"ok":true}' };
      });
    try {
      await runTest();
    } finally {
      await running?.close();
      running = undefined;
    }
  });

  function target(): FunctionRunTarget {
    return {
      filePath: fnPath,
      jobName: undefined,
      config: { path: path.join(cwd, "tailor.config.ts") } as FunctionRunTarget["config"],
      client: mockOperatorClient({}),
      workspaceId: "ws-1",
      authNamespace: "auth",
      machineUser: { name: "admin", id: "mu-1", attributes: null, attributeList: [] },
    };
  }

  async function start(options: Partial<FunctionRunWatchOptions> = {}): Promise<FunctionRunWatch> {
    running = await startFunctionRunWatch({
      target: target(),
      argFile: undefined,
      initialArg: undefined,
      signal: undefined,
      ...options,
    });
    return running;
  }

  async function stop(watchHandle: FunctionRunWatch): Promise<void> {
    await watchHandle.close();
    running = undefined;
  }

  function argFileFrom(stderr: string): string {
    return assertDefined(
      /Edit (\S+) to change/.exec(stripVTControlCharacters(stderr))?.[1],
      "no arg file path",
    );
  }

  test("prints a Ready line naming a temporary argument file seeded with --arg, then runs with it", async () => {
    using stderr = captureStderr();

    await start({ initialArg: { a: 1 } });

    await vi.waitFor(() => expect(executeScriptReportingStart).toHaveBeenCalledTimes(1));
    expect(stripVTControlCharacters(stderr.output)).toMatch(/Ready! .*fn\.ts.*\(\^C to quit\)/);
    const argFile = argFileFrom(stderr.output);
    expect(JSON.parse(fs.readFileSync(argFile, "utf8"))).toEqual({ a: 1 });
    expect(executeScriptReportingStart).toHaveBeenCalledWith(
      expect.objectContaining({ arg: { a: 1 } }),
    );
  });

  test("seeds the temporary argument file with {} when --arg is absent", async () => {
    using stderr = captureStderr();

    await start();

    await vi.waitFor(() => expect(executeScriptReportingStart).toHaveBeenCalledTimes(1));
    expect(JSON.parse(fs.readFileSync(argFileFrom(stderr.output), "utf8"))).toEqual({});
  });

  test("seeds the temporary argument file with null and sends it when --arg is null", async () => {
    using stderr = captureStderr();

    await start({ initialArg: null });

    await vi.waitFor(() => expect(executeScriptReportingStart).toHaveBeenCalledTimes(1));
    expect(JSON.parse(fs.readFileSync(argFileFrom(stderr.output), "utf8"))).toBeNull();
    expect(executeScriptReportingStart).toHaveBeenCalledWith(
      expect.objectContaining({ arg: null }),
    );
  });

  test("marks each run with --> and <-- lines carrying its execution ID", async () => {
    using stderr = captureStderr();
    await start();
    await vi.waitFor(() => expect(stripVTControlCharacters(stderr.output)).toContain("<--"));

    vi.mocked(executeScriptReportingStart).mockImplementationOnce(async (options) => {
      options.onStart?.("exec-2");
      return { success: false, logs: "", result: "", error: "boom" };
    });
    watcher.emit("change", fnPath);

    await vi.waitFor(() => expect(stripVTControlCharacters(stderr.output)).toContain("[FAILED]"));
    const output = stripVTControlCharacters(stderr.output);
    expect(output).toMatch(new RegExp(`^${TIMESTAMP}   --> plain "fn" \\[exec-1\\]$`, "m"));
    expect(output).toMatch(
      new RegExp(`^${TIMESTAMP}  <--  \\[OK\\] plain "fn" \\[exec-1\\]$`, "m"),
    );
    expect(output).toMatch(new RegExp(`^${TIMESTAMP}   --> plain "fn" \\[exec-2\\]$`, "m"));
    expect(output).toMatch(
      new RegExp(`^${TIMESTAMP}  <--  \\[FAILED\\] plain "fn" \\[exec-2\\]$`, "m"),
    );
    expect(output).toContain("boom");
    expect(beginUserModuleRun).toHaveBeenCalledTimes(2);
  });

  test("runs again with the new value after the argument file changes", async () => {
    using stderr = captureStderr();
    await start();
    await vi.waitFor(() => expect(executeScriptReportingStart).toHaveBeenCalledTimes(1));

    const argFile = argFileFrom(stderr.output);
    fs.writeFileSync(argFile, '{"b":2}');
    watcher.emit("change", argFile);

    await vi.waitFor(() => expect(executeScriptReportingStart).toHaveBeenCalledTimes(2));
    expect(executeScriptReportingStart).toHaveBeenLastCalledWith(
      expect.objectContaining({ arg: { b: 2 } }),
    );
  });

  test("runs again when the watcher reports the argument file with backslashes, as it does on Windows", async () => {
    using stderr = captureStderr();
    await start();
    await vi.waitFor(() => expect(executeScriptReportingStart).toHaveBeenCalledTimes(1));

    const argFile = argFileFrom(stderr.output);
    fs.writeFileSync(argFile, '{"b":2}');
    watcher.emit("change", argFile.replaceAll("/", "\\"));

    await vi.waitFor(() => expect(executeScriptReportingStart).toHaveBeenCalledTimes(2));
    expect(executeScriptReportingStart).toHaveBeenLastCalledWith(
      expect.objectContaining({ arg: { b: 2 } }),
    );
  });

  test("runs again when a dependency is stored and reported with backslashes, as on Windows", async () => {
    const dependency = path.join(cwd, "lib", "dep.ts").replaceAll("/", "\\");
    vi.mocked(bundleForRun).mockResolvedValue({
      bundledCode: "code",
      scriptName: "test-run--fn.js",
      sourceFiles: [fnPath, dependency],
    });
    await start();
    await vi.waitFor(() => expect(executeScriptReportingStart).toHaveBeenCalledTimes(1));

    watcher.emit("change", dependency);

    await vi.waitFor(() => expect(executeScriptReportingStart).toHaveBeenCalledTimes(2));
  });

  test("reports invalid JSON in the argument file without running, and runs once it is fixed", async () => {
    using stderr = captureStderr();
    await start();
    await vi.waitFor(() => expect(executeScriptReportingStart).toHaveBeenCalledTimes(1));
    const argFile = argFileFrom(stderr.output);

    fs.writeFileSync(argFile, "{broken");
    watcher.emit("change", argFile);
    await vi.waitFor(() => expect(stripVTControlCharacters(stderr.output)).toContain("[ERROR]"));
    expect(stripVTControlCharacters(stderr.output)).toMatch(
      new RegExp(`^${TIMESTAMP} {12}\\[ERROR\\] Invalid JSON in .*arg\\.json`, "m"),
    );
    expect(executeScriptReportingStart).toHaveBeenCalledTimes(1);

    fs.writeFileSync(argFile, '{"c":3}');
    watcher.emit("change", argFile);
    await vi.waitFor(() => expect(executeScriptReportingStart).toHaveBeenCalledTimes(2));
    expect(executeScriptReportingStart).toHaveBeenLastCalledWith(
      expect.objectContaining({ arg: { c: 3 } }),
    );
  });

  test.each([
    [
      "detection",
      () => vi.mocked(detectFunctionType).mockRejectedValueOnce(new Error("detect boom")),
    ],
    ["bundling", () => vi.mocked(bundleForRun).mockRejectedValueOnce(new Error("bundle boom"))],
    [
      "the request",
      () => vi.mocked(executeScriptReportingStart).mockRejectedValueOnce(new Error("request boom")),
    ],
  ])("reports a failure in %s and keeps watching", async (_stage, fail) => {
    using stderr = captureStderr();
    fail();

    await start();
    await vi.waitFor(() =>
      expect(stripVTControlCharacters(stderr.output)).toMatch(
        new RegExp(`^${TIMESTAMP} {12}\\[ERROR\\] \\w+ boom$`, "m"),
      ),
    );
    expect(stripVTControlCharacters(stderr.output)).not.toContain("Suggestion:");
    watcher.emit("change", fnPath);

    await vi.waitFor(() => expect(stripVTControlCharacters(stderr.output)).toContain("<--  [OK]"));
  });

  test.each([
    [7, "fn.ts:7: Invalid syntax: Expression expected"],
    [undefined, "fn.ts: Invalid syntax: Expression expected"],
  ])(
    "prints a syntax error's source location with line %s and keeps watching",
    async (line, message) => {
      using stderr = captureStderr();
      vi.mocked(detectFunctionType).mockRejectedValueOnce(
        syntaxInvalidError({
          code: "InvalidSyntax",
          message: "Expression expected",
          filename: fnPath,
          startLine: line,
        }),
      );

      await start();

      await vi.waitFor(() =>
        expect(stripVTControlCharacters(stderr.output)).toContain(`[ERROR] ${message}\n`),
      );
      expect(executeScriptReportingStart).not.toHaveBeenCalled();
      watcher.emit("change", fnPath);

      await vi.waitFor(() =>
        expect(stripVTControlCharacters(stderr.output)).toContain("<--  [OK]"),
      );
    },
  );

  test("prints a failure's details and suggestion under its [ERROR] line", async () => {
    using stderr = captureStderr();
    vi.mocked(detectFunctionType).mockRejectedValueOnce(
      CLIError({
        code: "WORKFLOW_JOB_AMBIGUOUS",
        message: "Multiple workflow jobs found.",
        details: 'Available jobs:\n  - "a"',
        suggestion: "Run `tailor workflow run <file> --job <name>` to select one.",
      }),
    );

    await start();

    await vi.waitFor(() =>
      expect(stripVTControlCharacters(stderr.output)).toContain(
        "Suggestion: Run `tailor workflow run <file> --job <name>` to select one.",
      ),
    );
    const output = stripVTControlCharacters(stderr.output);
    expect(output).toMatch(
      new RegExp(`^${TIMESTAMP} {12}\\[ERROR\\] Multiple workflow jobs found\\.$`, "m"),
    );
    expect(output).toMatch(/^ {2}Available jobs:$/m);
  });

  test("prints a thrown value that is not an Error line by line", async () => {
    using stderr = captureStderr();
    vi.mocked(detectFunctionType).mockRejectedValueOnce("first\nsecond");

    await start();

    await vi.waitFor(() =>
      expect(stripVTControlCharacters(stderr.output)).toMatch(/\[ERROR\] first\n {2}second$/m),
    );
  });

  test("prints the suggestion of an RPC failure under its [ERROR] line", async () => {
    using stderr = captureStderr();
    vi.mocked(executeScriptReportingStart).mockRejectedValueOnce(
      new ConnectError("invalid token", Code.Unauthenticated),
    );

    await start();

    await vi.waitFor(() =>
      expect(stripVTControlCharacters(stderr.output)).toMatch(
        /^ {2}Suggestion: Check the active token and profile with `tailor auth status`/m,
      ),
    );
    expect(stripVTControlCharacters(stderr.output)).toMatch(
      new RegExp(`^${TIMESTAMP} {12}\\[ERROR\\] \\[unauthenticated\\] invalid token$`, "m"),
    );
  });

  test("watches the function file, the argument file, and the files any bundle read", async () => {
    using stderr = captureStderr();
    const helper = path.join(cwd, "helper.ts");
    vi.mocked(bundleForRun).mockResolvedValueOnce({
      bundledCode: "code",
      scriptName: "test-run--fn.js",
      sourceFiles: [fnPath, helper],
    });

    await start();
    await vi.waitFor(() => expect(executeScriptReportingStart).toHaveBeenCalledTimes(1));
    expect(watch).toHaveBeenCalledWith(
      expect.arrayContaining([fs.realpathSync(fnPath), argFileFrom(stderr.output)]),
      expect.anything(),
    );

    vi.mocked(bundleForRun).mockRejectedValueOnce(new Error("bundle boom"));
    watcher.emit("change", helper);
    await vi.waitFor(() =>
      expect(stripVTControlCharacters(stderr.output)).toContain("bundle boom"),
    );

    watcher.emit("change", fnPath);
    await vi.waitFor(() => expect(executeScriptReportingStart).toHaveBeenCalledTimes(2));
    expect(watcher.unwatch).not.toHaveBeenCalled();
  });

  test("rescans the watched files when CHOKIDAR_USEPOLLING asks for polling", async () => {
    using _stderr = captureStderr();
    vi.stubEnv("CHOKIDAR_USEPOLLING", "true");
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });

    await start();

    expect(watch).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ rescanInterval: 100 }),
    );
  });

  test("does not add a file to the watcher again when the bundle reads it again", async () => {
    using _stderr = captureStderr();
    using outside = tempCwd("function-run-watch-outside-");
    const helper = path.join(fs.realpathSync(outside.dir), "helper.ts");
    fs.writeFileSync(helper, "export const value = 1;\n");
    process.chdir(cwd);
    const bundle = (sourceFiles: string[]) => ({
      bundledCode: "code",
      scriptName: "test-run--fn.js",
      sourceFiles,
    });
    vi.mocked(bundleForRun)
      .mockResolvedValueOnce(bundle([fnPath, helper]))
      .mockResolvedValueOnce(bundle([fnPath]))
      .mockResolvedValueOnce(bundle([fnPath, helper]));
    await start();
    await vi.waitFor(() => expect(executeScriptReportingStart).toHaveBeenCalledTimes(1));
    for (const runs of [2, 3]) {
      watcher.emit("change", fnPath);
      await vi.waitFor(() => expect(executeScriptReportingStart).toHaveBeenCalledTimes(runs));
    }

    expect(watcher.add).toHaveBeenCalledExactlyOnceWith([fs.realpathSync(helper)]);
  });

  describe("with the real file watcher", () => {
    aroundEach(async (runTest) => {
      const actual = await vi.importActual<typeof Zygiella>("zygiella");
      vi.mocked(watch).mockImplementation(actual.watch);
      await runTest();
    });

    test("runs again for a dependency saved just before the watch starts tracking it", async () => {
      using _stderr = captureStderr();
      const dependency = path.join(fs.realpathSync(cwd), "dep.ts");
      fs.writeFileSync(dependency, "export const value = 1;\n");
      vi.mocked(bundleForRun).mockImplementationOnce(async () => {
        fs.writeFileSync(dependency, "export const value = 22;\n");
        return {
          bundledCode: "code",
          scriptName: "test-run--fn.js",
          sourceFiles: [fnPath, dependency],
        };
      });

      await start();

      await vi.waitFor(() => expect(executeScriptReportingStart).toHaveBeenCalledTimes(2), {
        timeout: 5000,
      });
    });

    test("runs again for a dependency in a dot directory of the project", async () => {
      using _stderr = captureStderr();
      const dependency = path.join(fs.realpathSync(cwd), ".generated", "dep.ts");
      fs.mkdirSync(path.dirname(dependency));
      fs.writeFileSync(dependency, "export const value = 1;\n");
      vi.mocked(bundleForRun).mockResolvedValue({
        bundledCode: "code",
        scriptName: "test-run--fn.js",
        sourceFiles: [fnPath, dependency],
      });
      await start();
      await vi.waitFor(() => expect(executeScriptReportingStart).toHaveBeenCalledTimes(1));
      await settle();

      fs.writeFileSync(dependency, "export const value = 22;\n");

      await vi.waitFor(() => expect(executeScriptReportingStart).toHaveBeenCalledTimes(2), {
        timeout: 5000,
      });
    });
  });

  test("runs once more after a run in flight, however many changes arrived meanwhile", async () => {
    using _stderr = captureStderr();
    let release: (() => void) | undefined;
    vi.mocked(executeScriptReportingStart).mockImplementationOnce(async (options) => {
      options.onStart?.("exec-1");
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return { success: true, logs: "", result: "" };
    });

    await start();
    await vi.waitFor(() => expect(release).toBeDefined());
    watcher.emit("change", fnPath);
    watcher.emit("change", fnPath);
    await settle();
    watcher.emit("change", fnPath);
    await settle();
    expect(executeScriptReportingStart).toHaveBeenCalledTimes(1);

    release?.();
    await vi.waitFor(() => expect(executeScriptReportingStart).toHaveBeenCalledTimes(2));
    await settle();
    expect(executeScriptReportingStart).toHaveBeenCalledTimes(2);
  });

  test.each([
    ["add", "lib.ts"],
    ["change", "lib.ts"],
    ["unlink", "lib.ts"],
    ["add", "data.json"],
    ["change", "lib.mjs"],
    ["change", "view.tsx"],
  ] as const)("runs again on %s of %s after loading the function failed", async (event, file) => {
    using stderr = captureStderr();
    vi.mocked(detectFunctionType).mockRejectedValueOnce(
      syntaxInvalidError({
        code: "InvalidSyntax",
        message: "Expression expected",
        filename: path.join(cwd, "lib.ts"),
        startLine: 1,
      }),
    );

    await start();
    await vi.waitFor(() =>
      expect(stripVTControlCharacters(stderr.output)).toContain("Invalid syntax"),
    );
    watcher.emit(event, path.join(cwd, file));

    await vi.waitFor(() => expect(executeScriptReportingStart).toHaveBeenCalledTimes(1));
  });

  test.each([
    [["add", "change", "unlink"], "watch.log"],
    [["add", "change", "unlink"], "public/style.css"],
    [["add", "change", "unlink"], "lib.js.map"],
    [["add", "change", "unlink"], "mail.ejs"],
    [["change", "unlink"], "errors.json"],
  ] as const)(
    "does not run again on %s of %s after loading the function failed",
    async (events, file) => {
      using stderr = captureStderr();
      vi.mocked(detectFunctionType).mockRejectedValueOnce(new Error("detect boom"));

      await start();
      await vi.waitFor(() =>
        expect(stripVTControlCharacters(stderr.output)).toContain("detect boom"),
      );
      for (const event of events) watcher.emit(event, path.join(cwd, file));
      await settle();

      expect(detectFunctionType).toHaveBeenCalledTimes(1);
    },
  );

  test("does not run again for a project file added, changed, or removed after the function was prepared", async () => {
    using _stderr = captureStderr();
    await start();
    await vi.waitFor(() => expect(executeScriptReportingStart).toHaveBeenCalledTimes(1));

    watcher.emit("add", path.join(cwd, "lib", "other.ts"));
    watcher.emit("change", path.join(cwd, "lib", "other.ts"));
    watcher.emit("unlink", path.join(cwd, "lib", "other.ts"));
    await settle();

    expect(executeScriptReportingStart).toHaveBeenCalledTimes(1);
  });

  test("watches the project directory except installed packages, dot directories, and build output", async () => {
    using stderr = captureStderr();
    vi.stubEnv("TAILOR_BUILD_OUTPUT_DIR", "build-out");
    try {
      await start();
    } finally {
      vi.unstubAllEnvs();
    }
    await vi.waitFor(() => expect(executeScriptReportingStart).toHaveBeenCalledTimes(1));

    const [paths, options] = assertDefined(vi.mocked(watch).mock.calls[0], "watch not called");
    expect(paths).toContain(cwd);
    const ignored = options?.ignored as (file: string) => boolean;
    expect(ignored(path.join(cwd, "node_modules", "lib", "index.js"))).toBe(true);
    expect(ignored(path.join(cwd, ".git", "HEAD"))).toBe(true);
    expect(ignored(path.join(cwd, "build-out", "test-run", "test-run--fn.entry.js"))).toBe(true);
    expect(ignored(path.join(cwd, "lib", "sum.ts"))).toBe(false);
    expect(ignored(argFileFrom(stderr.output))).toBe(false);
  });

  test("removes the temporary argument file and its signal handlers when closed", async () => {
    using stderr = captureStderr();
    const signalHandlers = STOP_SIGNALS.map((signal) => process.listeners(signal));
    const watchHandle = await start();
    await vi.waitFor(() => expect(executeScriptReportingStart).toHaveBeenCalledTimes(1));
    const argFile = argFileFrom(stderr.output);

    await stop(watchHandle);

    expect(fs.existsSync(path.dirname(argFile))).toBe(false);
    expect(watcher.close).toHaveBeenCalledWith();
    expect(STOP_SIGNALS.map((signal) => process.listeners(signal))).toEqual(signalHandlers);
  });

  test.each(STOP_SIGNALS)(
    "removes the temporary argument file and exits with 0 on %s",
    async (signal) => {
      using stderr = captureStderr();
      const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
      const signalHandlers = process.listeners(signal);
      try {
        await start();
        await vi.waitFor(() => expect(executeScriptReportingStart).toHaveBeenCalledTimes(1));
        const onStopSignal = assertDefined(
          process.listeners(signal).find((listener) => !signalHandlers.includes(listener)),
          `no ${signal} handler registered`,
        );

        onStopSignal(signal);

        expect(fs.existsSync(path.dirname(argFileFrom(stderr.output)))).toBe(false);
        expect(exit).toHaveBeenCalledWith(0);
      } finally {
        exit.mockRestore();
      }
    },
  );

  test("leaves a given --arg-file in place", async () => {
    using stderr = captureStderr();
    const argFile = path.join(cwd, "arg.json");
    fs.writeFileSync(argFile, '{"a":1}');

    const watchHandle = await start({ argFile });
    await vi.waitFor(() =>
      expect(executeScriptReportingStart).toHaveBeenCalledWith(
        expect.objectContaining({ arg: { a: 1 } }),
      ),
    );
    expect(argFileFrom(stderr.output)).toBe("arg.json");

    await stop(watchHandle);
    expect(fs.readFileSync(argFile, "utf8")).toBe('{"a":1}');
  });

  test("writes one JSON line per run to stdout and no arrow lines under --json", async () => {
    using stdout = captureStdoutStream();
    using stderr = captureStderr();
    using _json = jsonMode();

    await start();
    await vi.waitFor(() => expect(executeScriptReportingStart).toHaveBeenCalledTimes(1));
    watcher.emit("change", fnPath);
    await vi.waitFor(() => expect(stdout.output.trim().split("\n")).toHaveLength(2));

    const records = stdout.output
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as unknown);
    const record = {
      success: true,
      scriptName: "test-run--fn.js",
      functionType: "plain",
      functionName: "fn",
      logs: "",
      result: '{"ok":true}',
    };
    expect(records).toEqual([
      { ...record, executionId: "exec-1" },
      { ...record, executionId: "exec-2" },
    ]);
    expect(stripVTControlCharacters(stderr.output)).not.toMatch(/-->|<--/);
    expect(stripVTControlCharacters(stderr.output)).toContain("Ready!");
  });

  test("reports a failure as a JSON error envelope on stderr under --json", async () => {
    using _stdout = captureStdoutStream();
    using stderr = captureStderr();
    using _json = jsonMode();
    vi.mocked(detectFunctionType).mockRejectedValueOnce(
      CLIError({ code: "FUNCTION_TYPE_UNDETECTED", message: "Could not detect function type." }),
    );

    await start();

    await vi.waitFor(() =>
      expect(stderr.output).toContain('{"error":{"code":"FUNCTION_TYPE_UNDETECTED"'),
    );
    expect(stripVTControlCharacters(stderr.output)).not.toContain("[ERROR]");
  });

  describe("onEvent", () => {
    function collect() {
      const events: FunctionRunWatchEvent[] = [];
      return { events, onEvent: (event: FunctionRunWatchEvent) => events.push(event) };
    }
    const types = (events: FunctionRunWatchEvent[]) => events.map((event) => event.type);

    test("reports ready, then one started and one finished per run, and prints nothing itself", async () => {
      using stderr = captureStderr();
      const { events, onEvent } = collect();

      await start({ onEvent });
      await vi.waitFor(() => expect(types(events)).toContain("finished"));

      expect(types(events)).toEqual(["ready", "started", "finished"]);
      expect(events[2]).toEqual({
        type: "finished",
        record: {
          success: true,
          scriptName: "test-run--fn.js",
          functionType: "plain",
          functionName: "fn",
          logs: "",
          result: '{"ok":true}',
          executionId: "exec-1",
        },
      });
      expect(stripVTControlCharacters(stderr.output)).not.toMatch(/Ready!|-->|<--/);
    });

    test("names the argument file in ready", async () => {
      const { events, onEvent } = collect();
      const argFile = path.join(cwd, "arg.json");
      fs.writeFileSync(argFile, "{}");

      await start({ onEvent, argFile });

      expect(events[0]).toEqual({ type: "ready", argFile: fs.realpathSync(argFile) });
    });

    test.each(["finished", "failed"] as const)(
      "stops waiting for the run in flight when closed, and reports no %s after it",
      async (outcome) => {
        const { events, onEvent } = collect();
        let runSignal: AbortSignal | undefined;
        let settleRun: () => void = () => {};
        vi.mocked(executeScriptReportingStart).mockImplementation(
          (options) =>
            new Promise((resolve, reject) => {
              runSignal = options.signal;
              options.onStart?.("exec-1");
              settleRun = () =>
                outcome === "finished"
                  ? resolve({ success: true, logs: "", result: "{}" })
                  : reject(new Error("lost"));
            }),
        );
        const watchHandle = await start({ onEvent });
        await vi.waitFor(() => expect(executeScriptReportingStart).toHaveBeenCalledTimes(1));

        await stop(watchHandle);
        settleRun();
        await settle(20);

        expect(runSignal?.aborted).toBe(true);
        expect(types(events)).toEqual(["ready", "started"]);
      },
    );

    test("stops a run whose function is being prepared when closed, before watching its files or executing it", async () => {
      const { events, onEvent } = collect();
      let prepared: () => void = () => {};
      vi.mocked(bundleForRun).mockImplementation(
        () =>
          new Promise((resolve) => {
            prepared = () =>
              resolve({
                bundledCode: "code",
                scriptName: "test-run--fn.js",
                sourceFiles: [fnPath, path.join(cwd, "dep.ts")],
              });
          }),
      );
      const watchHandle = await start({ onEvent });
      await vi.waitFor(() => expect(bundleForRun).toHaveBeenCalledTimes(1));

      await stop(watchHandle);
      prepared();
      await settle(20);

      expect(watcher.add).not.toHaveBeenCalled();
      expect(executeScriptReportingStart).not.toHaveBeenCalled();
      expect(types(events)).toEqual(["ready", "started"]);
    });

    test("closes when its signal aborts, and a close() meanwhile waits for that close to end", async () => {
      const controller = new AbortController();
      const watchHandle = await start({ onEvent: () => {}, signal: controller.signal });
      let closeWatcher: () => void = () => {};
      watcher.close.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            closeWatcher = resolve;
          }),
      );

      controller.abort();
      let closedAgain = false;
      const again = watchHandle.close().then(() => {
        closedAgain = true;
      });
      await settle(20);
      expect(closedAgain).toBe(false);
      closeWatcher();
      await again;

      expect(watcher.close.mock.calls).toEqual([[]]);
      await watchHandle.closed;
    });

    test("stops listening to its signal once closed", async () => {
      const controller = new AbortController();
      const watchHandle = await start({ onEvent: () => {}, signal: controller.signal });

      await stop(watchHandle);

      expect(getEventListeners(controller.signal, "abort")).toEqual([]);
    });

    test("rejects with the signal's reason once the watcher is closed and the temporary argument file removed, reporting nothing, when its signal aborts before the watch is ready", async () => {
      const { events, onEvent } = collect();
      const controller = new AbortController();
      const reason = new Error("stopped");
      const tmpDir = path.join(cwd, "tmp");
      fs.mkdirSync(tmpDir);
      vi.stubEnv("TMPDIR", tmpDir);
      onTestFinished(() => void vi.unstubAllEnvs());
      watcher.close.mockImplementation(() => {
        watcher.removeAllListeners();
        return new Promise((resolve) => setImmediate(resolve));
      });
      vi.mocked(watch).mockImplementation(() => {
        setImmediate(() => {
          controller.abort(reason);
          watcher.emit("ready");
        });
        return watcher as never;
      });

      await expect(start({ onEvent, signal: controller.signal })).rejects.toBe(reason);
      expect(fs.readdirSync(tmpDir)).toEqual([]);
      expect(events).toEqual([]);
      expect(watcher.close.mock.calls).toEqual([[]]);
      expect(executeScriptReportingStart).not.toHaveBeenCalled();
    });

    test.each([
      { abortOn: "ready", runOnStart: true, expected: [["ready"], 0] },
      { abortOn: "ready", runOnStart: false, expected: [["ready"], 1] },
      { abortOn: "scheduled", runOnStart: false, expected: [["ready", "scheduled"], 1] },
      { abortOn: "started", runOnStart: true, expected: [["ready", "started"], 0] },
    ] as const)(
      "reports and bundles nothing more once its $abortOn callback aborts its signal (runOnStart: $runOnStart)",
      async ({ abortOn, runOnStart, expected }) => {
        const controller = new AbortController();
        const events: FunctionRunWatchEvent[] = [];
        const argFile = path.join(cwd, "arg.json");
        fs.writeFileSync(argFile, "{}");
        vi.mocked(watch).mockImplementation(() => {
          setImmediate(() => {
            watcher.emit("change", fnPath);
            watcher.emit("ready");
          });
          return watcher as never;
        });

        await start({
          onEvent: (event) => {
            events.push(event);
            if (event.type === abortOn) controller.abort();
          },
          argFile,
          runOnStart,
          signal: controller.signal,
        });
        await settle(250);

        expect([types(events), vi.mocked(bundleForRun).mock.calls.length]).toEqual(expected);
      },
    );

    test.each([
      {
        name: "throws",
        listener: () => {
          throw new Error("listener broke");
        },
      },
      { name: "rejects", listener: () => Promise.reject(new Error("listener broke")) },
    ])(
      "keeps running, queueing, and reporting failures when the listener $name, warning once",
      async ({ listener }) => {
        using stderr = captureStderr();
        let settleRun: () => void = () => {};
        vi.mocked(executeScriptReportingStart).mockImplementation(
          (options) =>
            new Promise((resolve) => {
              options.onStart?.("exec-1");
              settleRun = () => resolve({ success: true, logs: "", result: "{}" });
            }),
        );
        const onEvent = vi.fn<(event: FunctionRunWatchEvent) => unknown>(listener);
        await start({ onEvent });
        await vi.waitFor(() => expect(executeScriptReportingStart).toHaveBeenCalledTimes(1));

        watcher.emit("change", fnPath);
        await vi.waitFor(() =>
          expect(onEvent.mock.calls.map(([event]) => event.type)).toContain("queued"),
        );
        vi.mocked(detectFunctionType).mockRejectedValueOnce(new Error("load failed"));
        settleRun();
        await vi.waitFor(() =>
          expect(onEvent.mock.calls.map(([event]) => event.type)).toContain("failed"),
        );

        expect(onEvent.mock.calls.map(([event]) => event.type)).toEqual([
          "ready",
          "started",
          "scheduled",
          "queued",
          "finished",
          "started",
          "failed",
        ]);
        expect(
          stripVTControlCharacters(stderr.output).match(/A progress listener failed/g),
        ).toEqual(["A progress listener failed"]);
      },
    );

    test("reports scheduled when a watched file changes, before the run starts", async () => {
      const { events, onEvent } = collect();
      await start({ onEvent });
      await vi.waitFor(() => expect(types(events)).toContain("finished"));
      events.length = 0;

      watcher.emit("change", fnPath);
      await vi.waitFor(() => expect(types(events)).toContain("finished"));

      expect(types(events)).toEqual(["scheduled", "started", "finished"]);
    });

    test("reports a failed run as failed with the error envelope, after started", async () => {
      const { events, onEvent } = collect();
      vi.mocked(detectFunctionType).mockRejectedValueOnce(
        CLIError({
          code: "FUNCTION_TYPE_UNDETECTED",
          message: "Could not detect function type.",
          suggestion: "Export a resolver.",
        }),
      );

      await start({ onEvent });
      await vi.waitFor(() => expect(types(events)).toContain("failed"));

      expect(types(events)).toEqual(["ready", "started", "failed"]);
      expect(events[2]).toMatchObject({
        type: "failed",
        error: {
          error: {
            code: "FUNCTION_TYPE_UNDETECTED",
            message: "Could not detect function type.",
            suggestion: "Export a resolver.",
          },
        },
      });
    });

    test("reports a watcher error as watcherFailed and on stderr, and keeps the run in flight instead of emitting failed", async () => {
      using stderr = captureStderr();
      const { events, onEvent } = collect();
      let release: (() => void) | undefined;
      vi.mocked(executeScriptReportingStart).mockImplementationOnce(async (options) => {
        options.onStart?.("exec-1");
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return { success: true, logs: "", result: "" };
      });
      await start({ onEvent });
      await vi.waitFor(() => expect(release).toBeDefined());

      watcher.emit("error", new Error("EMFILE: too many open files"));
      await settle();
      release?.();
      await vi.waitFor(() => expect(types(events)).toContain("finished"));

      expect(types(events)).toEqual(["ready", "started", "watcherFailed", "finished"]);
      expect(events[2]).toMatchObject({
        type: "watcherFailed",
        error: { error: { message: "EMFILE: too many open files" } },
      });
      expect(stripVTControlCharacters(stderr.output)).toContain("EMFILE: too many open files");
    });

    test("reports each warning of a run as a warning event before the run's outcome", async () => {
      const { events, onEvent } = collect();
      vi.mocked(bundleForRun).mockImplementationOnce(async () => {
        reportWarning({
          type: "tsconfigCwdFallback",
          message: "No tsconfig found from the config's directory.",
          context: { baseDir: cwd },
        });
        return { bundledCode: "code", scriptName: "test-run--fn.js", sourceFiles: [fnPath] };
      });
      vi.mocked(detectFunctionType).mockResolvedValue({
        type: "resolver",
        name: "noInput",
        hasInput: false,
      });

      await start({ onEvent, initialArg: { a: 1 } });
      await vi.waitFor(() => expect(types(events)).toContain("finished"));

      expect(types(events)).toEqual(["ready", "started", "warning", "warning", "finished"]);
      expect(events.slice(2, 4)).toEqual([
        {
          type: "warning",
          warning: expect.objectContaining({ type: "tsconfigCwdFallback" }),
        },
        {
          type: "warning",
          warning: {
            type: "functionArgumentIgnored",
            message: expect.stringMatching(
              /^\S+arg\.json is ignored because this resolver has no input schema\. Define "input" in your resolver to use \S+arg\.json\.$/,
            ),
            context: { functionName: "noInput" },
          },
        },
      ]);
    });

    test("reports that a workflow job's started jobs do not run once per watch", async () => {
      const { events, onEvent } = collect();
      vi.mocked(detectFunctionType).mockResolvedValue({
        type: "workflow-job",
        name: "validate-order",
        exportName: "validateOrder",
      });

      await start({ onEvent });
      await vi.waitFor(() => expect(types(events)).toContain("finished"));
      watcher.emit("change", fnPath);
      await vi.waitFor(() =>
        expect(types(events).filter((type) => type === "finished")).toHaveLength(2),
      );

      expect(events.filter((event) => event.type === "warning")).toEqual([
        {
          type: "warning",
          warning: expect.objectContaining({
            type: "startedJobsNotRun",
            context: { job: "validate-order" },
          }),
        },
      ]);
    });

    test("holds back a change made while started paused and runs it once after resume", async () => {
      const { events, onEvent } = collect();
      const watch = await start({ onEvent, runOnStart: false, startPaused: true });

      watcher.emit("change", fnPath);
      watcher.emit("change", fnPath);
      await settle();
      expect(types(events)).toEqual(["ready"]);

      watch.resume();
      await vi.waitFor(() => expect(types(events)).toContain("finished"));
      await settle();

      expect(types(events)).toEqual(["ready", "scheduled", "started", "finished"]);
    });

    test("does not run a change that was held while paused when resume is called after the watch was closed", async () => {
      const { events, onEvent } = collect();
      const watch = await start({ onEvent, runOnStart: false, startPaused: true });
      watcher.emit("change", fnPath);
      await stop(watch);

      watch.resume();
      await new Promise((resolve) => setTimeout(resolve, 250));

      expect(types(events)).toEqual(["ready"]);
    });

    test("does not run anything on resume when nothing changed while paused", async () => {
      const { events, onEvent } = collect();
      const watch = await start({ onEvent, runOnStart: false, startPaused: true });

      watch.resume();
      await settle();
      expect(types(events)).toEqual(["ready"]);

      watcher.emit("change", fnPath);
      await vi.waitFor(() => expect(types(events)).toContain("finished"));

      expect(types(events)).toEqual(["ready", "scheduled", "started", "finished"]);
    });

    test("reports queued once for any number of changes during a run, and runs once more", async () => {
      const { events, onEvent } = collect();
      let release: (() => void) | undefined;
      vi.mocked(executeScriptReportingStart).mockImplementationOnce(async (options) => {
        options.onStart?.("exec-1");
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return { success: true, logs: "", result: "" };
      });
      await start({ onEvent });
      await vi.waitFor(() => expect(release).toBeDefined());

      watcher.emit("change", fnPath);
      await settle();
      watcher.emit("change", fnPath);
      await settle();
      release?.();
      await vi.waitFor(() => expect(types(events).filter((t) => t === "finished")).toHaveLength(2));

      expect(types(events)).toEqual([
        "ready",
        "started",
        "scheduled",
        "queued",
        "scheduled",
        "finished",
        "started",
        "finished",
      ]);
    });

    test("does not run on start when runOnStart is false, and runs on the first change", async () => {
      const { events, onEvent } = collect();

      await start({ onEvent, runOnStart: false });
      await settle();
      const beforeChange = [...types(events)];
      watcher.emit("change", fnPath);
      await vi.waitFor(() => expect(types(events)).toContain("finished"));

      expect([beforeChange, types(events)]).toEqual([
        ["ready"],
        ["ready", "scheduled", "started", "finished"],
      ]);
      expect(executeScriptReportingStart).toHaveBeenCalledTimes(1);
    });

    test("watches the files the function reads when it does not run on start, without executing it", async () => {
      const { events, onEvent } = collect();
      const helper = path.join(cwd, "helper.ts");
      vi.mocked(bundleForRun).mockResolvedValue({
        bundledCode: "code",
        scriptName: "test-run--fn.js",
        sourceFiles: [fnPath, helper],
      });

      await start({ onEvent, runOnStart: false });
      const executedOnStart = vi.mocked(executeScriptReportingStart).mock.calls.length;
      watcher.emit("change", helper);
      await vi.waitFor(() => expect(types(events)).toContain("finished"));

      expect([executedOnStart, types(events)]).toEqual([
        0,
        ["ready", "scheduled", "started", "finished"],
      ]);
    });

    test("holds back a change that arrives during the first preparation, and runs it once after ready", async () => {
      const { events, onEvent } = collect();
      let finishPreparing: (bundle: Awaited<ReturnType<typeof bundleForRun>>) => void = () => {};
      vi.mocked(bundleForRun).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishPreparing = resolve;
          }),
      );

      const starting = start({ onEvent, runOnStart: false });
      await vi.waitFor(() => expect(vi.mocked(bundleForRun)).toHaveBeenCalledTimes(1));
      watcher.emit("change", fnPath);
      await new Promise((resolve) => setTimeout(resolve, 250));
      const beforeReady = types(events);
      finishPreparing({
        bundledCode: "code",
        scriptName: "test-run--fn.js",
        sourceFiles: [fnPath],
      });
      await starting;
      await vi.waitFor(() => expect(types(events)).toContain("finished"));

      expect([beforeReady, types(events), vi.mocked(bundleForRun).mock.calls.length]).toEqual([
        [],
        ["ready", "scheduled", "started", "finished"],
        2,
      ]);
    });

    test("keeps a change that arrives during the first preparation of a paused watch, and runs it once after resume", async () => {
      const { events, onEvent } = collect();
      let finishPreparing: (bundle: Awaited<ReturnType<typeof bundleForRun>>) => void = () => {};
      vi.mocked(bundleForRun).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishPreparing = resolve;
          }),
      );

      const starting = start({ onEvent, runOnStart: false, startPaused: true });
      await vi.waitFor(() => expect(vi.mocked(bundleForRun)).toHaveBeenCalledTimes(1));
      watcher.emit("change", fnPath);
      finishPreparing({
        bundledCode: "code",
        scriptName: "test-run--fn.js",
        sourceFiles: [fnPath],
      });
      const watch = await starting;
      await new Promise((resolve) => setTimeout(resolve, 250));
      const beforeResume = types(events);
      watch.resume();
      await vi.waitFor(() => expect(types(events)).toContain("finished"));

      expect([beforeResume, types(events)]).toEqual([
        ["ready"],
        ["ready", "scheduled", "started", "finished"],
      ]);
    });

    test("still runs on the first change when the function cannot be bundled at start", async () => {
      const { events, onEvent } = collect();
      vi.mocked(bundleForRun).mockRejectedValueOnce(new Error("bundle boom"));

      await start({ onEvent, runOnStart: false });
      watcher.emit("add", path.join(cwd, "lib", "sum.ts"));
      await vi.waitFor(() => expect(types(events)).toContain("finished"));

      expect(types(events)).toEqual(["ready", "scheduled", "started", "finished"]);
    });

    test("does not register signal handlers when handleSignals is false", async () => {
      const signalHandlers = STOP_SIGNALS.map((signal) => process.listeners(signal));

      await start({ onEvent: () => {}, handleSignals: false });

      expect(STOP_SIGNALS.map((signal) => process.listeners(signal))).toEqual(signalHandlers);
    });
  });

  test("warns that the argument is ignored by a resolver without input unless it is {}", async () => {
    using stderr = captureStderr();
    vi.mocked(detectFunctionType).mockResolvedValue({
      type: "resolver",
      name: "noInput",
      hasInput: false,
    });

    await start();
    await vi.waitFor(() => expect(executeScriptReportingStart).toHaveBeenCalledTimes(1));
    expect(stderr.output).not.toContain("is ignored");

    const argFile = argFileFrom(stderr.output);
    fs.writeFileSync(argFile, '{"a":1}');
    watcher.emit("change", argFile);

    await vi.waitFor(() => expect(executeScriptReportingStart).toHaveBeenCalledTimes(2));
    expect(stderr.output).toContain("is ignored because this resolver has no input schema");
    expect(executeScriptReportingStart).toHaveBeenLastCalledWith(
      expect.objectContaining({ arg: undefined }),
    );
  });

  describe("a workflow job", () => {
    const skippedWarning = "the jobs it starts with `.start()` do not";

    interface RunTwiceStderr {
      output: string;
    }

    async function runTwice(
      stderr: RunTwiceStderr,
      overrides: Partial<FunctionRunTarget> = {},
    ): Promise<void> {
      vi.mocked(detectFunctionType).mockResolvedValue({
        type: "workflow-job",
        name: "validate-order",
        exportName: "validateOrder",
      });
      running = await startFunctionRunWatch({
        target: { ...target(), ...overrides },
        argFile: undefined,
        initialArg: undefined,
        signal: undefined,
      });
      await vi.waitFor(() => expect(executeScriptReportingStart).toHaveBeenCalledTimes(1));
      const argFile = argFileFrom(stderr.output);
      fs.writeFileSync(argFile, '{"b":2}');
      watcher.emit("change", argFile);
      await vi.waitFor(() => expect(executeScriptReportingStart).toHaveBeenCalledTimes(2));
    }

    test("warns once that started jobs are skipped, however many times it runs", async () => {
      using stderr = captureStderr();

      await runTwice(stderr);

      expect(stderr.output.split(skippedWarning)).toHaveLength(2);
    });

    test("does not warn when --name selected the job, since its deprecation warning came first", async () => {
      using stderr = captureStderr();

      await runTwice(stderr, { jobName: "validate-order" });

      expect(stderr.output).not.toContain(skippedWarning);
    });
  });

  test("re-reads a pre-bundled .js file on each run", async () => {
    using _stderr = captureStderr();
    const jsPath = path.join(cwd, "fn.js");
    fs.writeFileSync(jsPath, "export const main = () => 1;");

    await start({ target: { ...target(), filePath: jsPath } });
    await vi.waitFor(() =>
      expect(executeScriptReportingStart).toHaveBeenCalledWith(
        expect.objectContaining({ code: "export const main = () => 1;" }),
      ),
    );
    expect(watch).toHaveBeenCalledWith(
      expect.arrayContaining([fs.realpathSync(jsPath)]),
      expect.anything(),
    );

    fs.writeFileSync(jsPath, "export const main = () => 2;");
    watcher.emit("change", jsPath);

    await vi.waitFor(() =>
      expect(executeScriptReportingStart).toHaveBeenLastCalledWith(
        expect.objectContaining({ code: "export const main = () => 2;" }),
      ),
    );
    expect(bundleForRun).not.toHaveBeenCalled();
    expect(detectFunctionType).not.toHaveBeenCalled();
  });
});
