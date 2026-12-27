import * as fs from "node:fs";
import { Code, ConnectError } from "@connectrpc/connect";
import { runCommand } from "@politty/zod";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { aroundEach, describe, expect, test, vi } from "vitest";
import { bundleSettingsOf } from "#/cli/bundler/build-options";
import {
  awaitFunctionAsyncRun,
  startFunctionAsyncRun,
} from "#/cli/commands/function/function-async-run";
import { functionCommand } from "#/cli/commands/function/index";
import { runFunctionCommand } from "#/cli/commands/function/run";
import { loadConfigFile } from "#/cli/config/config-loader";
import { executeScriptReportingStart } from "#/cli/function/script-executor";
import { captureStderr, captureStdout } from "#/cli/test-helpers/capture-output";
import { fakeCliDeps, type FakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { neverAnswers } from "#/cli/test-helpers/deadline-read";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest, testWorkspaceId } from "#/cli/test-helpers/platform-login";
import { tailorArgv } from "#/cli/test-helpers/process-argv";
import { logger } from "#/cli/ui/logger";
import { sweepBeforeRun } from "#/cli/workflow/workflow-run-sweep";
import { definePlugins } from "#/configure/config/index";
import { kyselyTypePlugin } from "#/plugin/builtin/kysely-type/index";
import { bundleForRun } from "./bundle";
import { detectFunctionType } from "./detect";
import { RESULT_TOO_LARGE } from "./function-execution";
import { resolveFunctionRunTarget } from "./run";
import { loadScriptSchemaSnapshot, verifyScriptSchemaSnapshot } from "./script-scaffold";
import { startFunctionRunWatch } from "./watch";

vi.mock("#/cli/config/config-loader", async (importOriginal) => ({
  ...(await importOriginal()),
  loadConfigFile: vi.fn(),
}));

vi.mock("#/cli/function/script-executor", () => ({
  executeScriptReportingStart: vi.fn(),
}));

vi.mock("#/cli/commands/function/function-async-run", () => ({
  startFunctionAsyncRun: vi.fn(),
  awaitFunctionAsyncRun: vi.fn(),
}));

vi.mock("#/cli/workflow/workflow-run-sweep", () => ({
  sweepBeforeRun: vi.fn(),
}));

vi.mock("./detect", () => ({
  detectFunctionType: vi.fn().mockResolvedValue({ type: "plain", name: "main", hasInput: false }),
}));

vi.mock("./bundle", () => ({
  bundleForRun: vi.fn().mockResolvedValue({
    bundledCode: "export const main = async () => ({});",
    scriptName: "main.js",
  }),
}));

vi.mock("./watch", () => ({
  startFunctionRunWatch: vi.fn().mockResolvedValue({ closed: Promise.resolve() }),
}));

vi.mock("./script-scaffold", async (importActual) => {
  const actual = await importActual<object>();
  return {
    ...actual,
    loadScriptSchemaSnapshot: vi.fn().mockReturnValue(null),
    verifyScriptSchemaSnapshot: vi.fn(),
  };
});

const asyncRun = { runId: "r00abc-xyz", name: "tmp-fn-r00abc-xyz", executionId: "exec-1" };

function createClient() {
  return mockOperatorClient({
    getAuthMachineUser: {
      machineUser: {
        id: "machine-user-id",
      },
    },
  });
}

const PINNED_PROFILE = {
  workspaceId: testWorkspaceId,
  machineUser: "pinned-bot",
  machineUserOverride: "deny",
} as const;

describe("function run --json", () => {
  let scriptPath: string;
  let tsScriptPath: string;
  let client: ReturnType<typeof createClient>;
  let deps: FakeCliDeps;

  aroundEach(async (runTest) => {
    platformLoginForTest({
      workspaceId: testWorkspaceId,
      profiles: { dev: { workspaceId: testWorkspaceId } },
    });
    using tmp = tempDir("function-run-json-test-");
    const tmpDir = tmp.dir;
    scriptPath = path.join(tmpDir, "fn.js");
    fs.writeFileSync(scriptPath, "export default async function main() { return { ok: true }; }");
    tsScriptPath = path.join(tmpDir, "fix.ts");
    fs.writeFileSync(tsScriptPath, "export default async function main() { return { ok: true }; }");

    vi.mocked(executeScriptReportingStart).mockClear();
    vi.mocked(loadConfigFile).mockClear();
    vi.mocked(startFunctionRunWatch).mockClear();
    vi.mocked(verifyScriptSchemaSnapshot).mockReset();
    vi.mocked(loadScriptSchemaSnapshot).mockReset().mockReturnValue(null);
    vi.mocked(loadConfigFile).mockResolvedValue({
      kind: "config",
      config: {
        path: path.join(tmpDir, "tailor.config.ts"),
        auth: {
          name: "auth",
          machineUsers: {
            admin: {},
          },
        },
      },
      plugins: [],
    } as unknown as Awaited<ReturnType<typeof loadConfigFile>>);
    client = createClient();
    deps = fakeCliDeps({ client });
    vi.mocked(executeScriptReportingStart).mockResolvedValue({
      success: true,
      logs: "",
      result: '{"ok":true}',
    });
    vi.mocked(startFunctionAsyncRun).mockReset().mockResolvedValue(asyncRun);
    vi.mocked(awaitFunctionAsyncRun)
      .mockReset()
      .mockResolvedValue({
        state: "finished",
        result: { success: true, logs: "hello", result: '{"ok":true}' },
      });
    vi.mocked(sweepBeforeRun).mockReset();
    await runTest();
    vi.restoreAllMocks();
  });

  test("emits only a parseable JSON result to stdout", async () => {
    using stdout = captureStdout();
    using stderr = captureStderr();
    using _json = jsonMode();

    await runCommand(runFunctionCommand, [scriptPath, "--machine-user", "admin"], { deps });

    expect(JSON.parse(stdout.output)).toEqual({
      success: true,
      scriptName: "fn.js",
      logs: "",
      result: '{"ok":true}',
    });
    expect(stderr.output).not.toBe("");
  });

  test("uses machine user from profile default when --machine-user flag is absent", async () => {
    platformLoginForTest({
      profiles: { dev: { workspaceId: testWorkspaceId, machineUser: "profile-bot" } },
    });
    using stdout = captureStdout();
    using _stderr = captureStderr();
    using _json = jsonMode();

    await runCommand(runFunctionCommand, [scriptPath, "--profile", "dev"], { deps });

    expect(client.getAuthMachineUser).toHaveBeenCalledWith(
      expect.objectContaining({ name: "profile-bot" }),
    );
    expect(JSON.parse(stdout.output)).toMatchObject({ success: true });
  });

  test("falls back to first config machine user when profile default is absent", async () => {
    using stdout = captureStdout();
    using _stderr = captureStderr();
    using _json = jsonMode();

    await runCommand(runFunctionCommand, [scriptPath, "--profile", "dev"], { deps });

    expect(client.getAuthMachineUser).toHaveBeenCalledWith(
      expect.objectContaining({ name: "admin" }),
    );
    expect(JSON.parse(stdout.output)).toMatchObject({ success: true });
  });

  test("names the machineUser option and its flag when no machine user is found", async () => {
    vi.mocked(loadConfigFile).mockResolvedValue({
      kind: "config",
      config: { path: path.join(path.dirname(scriptPath), "tailor.config.ts") },
      plugins: [],
    } as unknown as Awaited<ReturnType<typeof loadConfigFile>>);

    await expect(
      resolveFunctionRunTarget(deps, { file: scriptPath, allowSchemaDrift: false }),
    ).rejects.toMatchObject({
      code: "MACHINE_USER_REQUIRED",
      suggestion:
        "Provide `machineUser` / `--machine-user`, set TAILOR_PLATFORM_MACHINE_USER_NAME, or set a profile default with 'tailor profile update <profile> --machine-user <name>', or ensure tailor.config.ts has machine users configured.",
    });
  });

  test("resolveFunctionRunTarget rejects when the Platform cannot return the machine user", async () => {
    const error = new ConnectError("unavailable", Code.Unavailable);
    client.getAuthMachineUser.mockRejectedValueOnce(error);

    await expect(
      resolveFunctionRunTarget(deps, {
        file: scriptPath,
        machineUser: "admin",
        allowSchemaDrift: false,
      }),
    ).rejects.toBe(error);
  });

  test("resolveFunctionRunTarget uses the ID of the deployed machine user, or the nil UUID", async () => {
    using debug = vi.spyOn(logger, "debug").mockImplementation(() => {});
    const params = { file: scriptPath, machineUser: "admin", allowSchemaDrift: false };

    const deployed = await resolveFunctionRunTarget(deps, params);
    expect(deployed.machineUser.id).toBe("machine-user-id");
    expect(debug).not.toHaveBeenCalled();
    expect(client.getAuthMachineUser).toHaveBeenCalledWith({
      workspaceId: testWorkspaceId,
      authNamespace: "auth",
      name: "admin",
    });

    client.getAuthMachineUser.mockRejectedValueOnce(new ConnectError("not found", Code.NotFound));
    const missing = await resolveFunctionRunTarget(deps, params);
    expect(missing.machineUser.id).toBe("00000000-0000-0000-0000-000000000000");
    expect(debug).toHaveBeenCalledWith(expect.stringContaining("is not deployed"));
  });

  test("resolveFunctionRunTarget rejects with its signal's reason when the signal aborts while it reads the machine user", async () => {
    const controller = new AbortController();
    const sent = Promise.withResolvers<void>();
    client.getAuthMachineUser.mockImplementationOnce((_request, options) => {
      sent.resolve();
      return neverAnswers(options?.signal);
    });

    const resolving = resolveFunctionRunTarget(deps, {
      file: scriptPath,
      machineUser: "admin",
      allowSchemaDrift: false,
      signal: controller.signal,
    });
    await sent.promise;
    controller.abort("stopped");

    await expect(resolving).rejects.toBe("stopped");
  });

  test("loads the config path from TAILOR_CONFIG_PATH when --config is absent", async () => {
    vi.stubEnv("TAILOR_CONFIG_PATH", "env/tailor.config.ts");
    using _stdout = captureStdout();
    using _stderr = captureStderr();
    using _json = jsonMode();
    try {
      await runCommand(runFunctionCommand, [scriptPath, "--machine-user", "admin"], { deps });
    } finally {
      vi.unstubAllEnvs();
    }

    expect(loadConfigFile).toHaveBeenCalledWith("env/tailor.config.ts");
  });

  test("does not warn about a deprecated name when invoked as run", async () => {
    using _stdout = captureStdout();
    using stderr = captureStderr();
    using _json = jsonMode();

    await runCommand(functionCommand, ["run", scriptPath, "--machine-user", "admin"], { deps });

    expect(stderr.output).not.toContain("deprecated");
  });

  describe("when the synchronous run is stopped by the Platform's time limit", () => {
    const stopped = {
      success: false,
      logs: "partial",
      result: "",
      error: "Execution timed out after 60 seconds",
    };

    test("points to the same command with --async, carrying the options it was given, in the JSON result", async () => {
      vi.mocked(executeScriptReportingStart).mockResolvedValue(stopped);
      const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
      using stdout = captureStdout();
      using _stderr = captureStderr();
      using _json = jsonMode();

      await runCommand(
        runFunctionCommand,
        [scriptPath, "--arg", '{"a":1}', "--machine-user", "admin", "--profile", "dev"],
        { deps },
      );

      const { suggestion } = JSON.parse(stdout.output) as { suggestion: string };
      expect(suggestion).toContain("tailor function run");
      expect(suggestion).toContain("--async");
      expect(suggestion).toContain(`'--arg={"a":1}'`);
      expect(suggestion).toContain("--machine-user=admin");
      expect(suggestion).toContain("--profile=dev");
      expect(suggestion).not.toMatch(/\d+ seconds/);
      expect(exit).toHaveBeenCalledWith(1);
    });

    test("keeps a file name that starts with a hyphen from being read as an option", async () => {
      vi.mocked(executeScriptReportingStart).mockResolvedValue(stopped);
      vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
      const dashed = path.join(path.dirname(scriptPath), "-backfill.js");
      fs.copyFileSync(scriptPath, dashed);
      vi.spyOn(process, "cwd").mockReturnValue(path.dirname(scriptPath));
      using stdout = captureStdout();
      using _stderr = captureStderr();
      using _json = jsonMode();

      await runCommand(runFunctionCommand, [dashed, "--machine-user", "admin"], { deps });

      const { suggestion } = JSON.parse(stdout.output) as { suggestion: string };
      expect(suggestion).toContain("function run ./-backfill.js --async");
    });

    test("keeps an argument file that starts with a hyphen bound to --arg-file", async () => {
      vi.mocked(executeScriptReportingStart).mockResolvedValue(stopped);
      vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
      const argFile = path.join(path.dirname(scriptPath), "-args.json");
      fs.writeFileSync(argFile, '{"a":1}');
      vi.spyOn(process, "cwd").mockReturnValue(path.dirname(scriptPath));
      using stdout = captureStdout();
      using _stderr = captureStderr();
      using _json = jsonMode();

      await runCommand(
        runFunctionCommand,
        [scriptPath, `--arg-file=${argFile}`, "--machine-user", "admin"],
        { deps },
      );

      const { suggestion } = JSON.parse(stdout.output) as { suggestion: string };
      expect(suggestion).toContain(`--arg-file=${argFile}`);
    });

    test("carries the env files it was given, in the order they are loaded", async () => {
      vi.mocked(executeScriptReportingStart).mockResolvedValue(stopped);
      vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
      const envFile = path.join(path.dirname(scriptPath), "base.env");
      fs.writeFileSync(envFile, "FUNCTION_RUN_TEST_ENV_FILE=1\n");
      const args = [
        scriptPath,
        `--env-file=${envFile}`,
        "--env-file-if-exists",
        "missing.env",
        "--machine-user",
        "admin",
      ];
      using _argv = tailorArgv(["function", "run", ...args]);
      using stdout = captureStdout();
      using _stderr = captureStderr();
      using _json = jsonMode();

      try {
        await runCommand(runFunctionCommand, args, { deps });
      } finally {
        delete process.env.FUNCTION_RUN_TEST_ENV_FILE;
      }

      const { suggestion } = JSON.parse(stdout.output) as { suggestion: string };
      expect(suggestion).toContain(
        `--env-file=${envFile} --env-file-if-exists=${path.resolve("missing.env")}`,
      );
    });

    test("prints the same hint after the error when the output is for a person", async () => {
      vi.mocked(executeScriptReportingStart).mockResolvedValue(stopped);
      vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
      using _stdout = captureStdout();
      using stderr = captureStderr();

      await runCommand(runFunctionCommand, [scriptPath, "--machine-user", "admin"], { deps });

      expect(stderr.output).toContain("synchronous run");
      expect(stderr.output).toContain("--async");
    });

    test("gives no hint for a failure that is not the time limit", async () => {
      vi.mocked(executeScriptReportingStart).mockResolvedValue({
        ...stopped,
        error: "Error: boom",
      });
      vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
      using stdout = captureStdout();
      using _stderr = captureStderr();
      using _json = jsonMode();

      await runCommand(runFunctionCommand, [scriptPath, "--machine-user", "admin"], { deps });

      expect(JSON.parse(stdout.output)).not.toHaveProperty("suggestion");
    });

    test("gives no hint for a read-only profile, which --async refuses", async () => {
      vi.mocked(executeScriptReportingStart).mockResolvedValue(stopped);
      platformLoginForTest({
        profiles: { dev: { workspaceId: testWorkspaceId, readonly: true } },
      });
      vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
      using stdout = captureStdout();
      using _stderr = captureStderr();
      using _json = jsonMode();

      await runCommand(
        runFunctionCommand,
        [scriptPath, "--machine-user", "admin", "--profile", "dev"],
        { deps },
      );

      expect(JSON.parse(stdout.output)).not.toHaveProperty("suggestion");
    });

    test("gives no hint when --name was given, which --async cannot be combined with", async () => {
      vi.mocked(executeScriptReportingStart).mockResolvedValue(stopped);
      vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
      using stdout = captureStdout();
      using _stderr = captureStderr();
      using _json = jsonMode();

      await runCommand(
        runFunctionCommand,
        [scriptPath, "--name", "job", "--machine-user", "admin"],
        { deps },
      );

      expect(JSON.parse(stdout.output)).not.toHaveProperty("suggestion");
    });
  });

  test("says what to do about a result that is too large", async () => {
    vi.mocked(executeScriptReportingStart).mockResolvedValue({
      success: false,
      logs: "",
      result: RESULT_TOO_LARGE,
      error: RESULT_TOO_LARGE,
    });
    vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    using stdout = captureStdout();
    using _stderr = captureStderr();
    using _json = jsonMode();

    await runCommand(runFunctionCommand, [scriptPath, "--machine-user", "admin"], { deps });

    expect(JSON.parse(stdout.output)).toMatchObject({
      error: RESULT_TOO_LARGE,
      suggestion: "Return or log less in one run.",
    });
  });

  describe("--async", () => {
    const runAsync = async (...extra: string[]) =>
      await runCommand(
        runFunctionCommand,
        [scriptPath, "--async", "--machine-user", "admin", ...extra],
        { deps },
      );

    test.each([
      { extra: ["--watch"], conflicting: "--watch" },
      { extra: ["--name", "job"], conflicting: "--name" },
    ])(
      "refuses $conflicting before anything is loaded or created",
      async ({ extra, conflicting }) => {
        using _stdout = captureStdout();
        using _stderr = captureStderr();
        using _json = jsonMode();

        const result = await runAsync(...extra);

        expect(result.error).toMatchObject({
          code: "FUNCTION_RUN_OPTIONS_CONFLICT",
          message: expect.stringContaining(conflicting),
        });
        expect(loadConfigFile).not.toHaveBeenCalled();
        expect(startFunctionAsyncRun).not.toHaveBeenCalled();
      },
    );

    test.each([
      { option: "--timeout", value: "30s" },
      { option: "--interval", value: "1s" },
    ])("refuses $option without --async, before anything is loaded", async ({ option, value }) => {
      using _stdout = captureStdout();
      using _stderr = captureStderr();
      using _json = jsonMode();

      const result = await runCommand(runFunctionCommand, [
        scriptPath,
        option,
        value,
        "--machine-user",
        "admin",
      ]);

      expect(result.error).toMatchObject({
        code: "FUNCTION_RUN_OPTIONS_CONFLICT",
        message: expect.stringContaining(option),
      });
      expect(loadConfigFile).not.toHaveBeenCalled();
    });

    test("starts the bundled script as an asynchronous run instead of executing it synchronously", async () => {
      using stdout = captureStdout();
      using _stderr = captureStderr();
      using _json = jsonMode();

      await runAsync("--arg", '{"a":1}');

      expect(startFunctionAsyncRun).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: testWorkspaceId,
          code: "export default async function main() { return { ok: true }; }",
          arg: { a: 1 },
          invoker: expect.objectContaining({ namespace: "auth", machineUserName: "admin" }),
        }),
      );
      expect(executeScriptReportingStart).not.toHaveBeenCalled();
      expect(sweepBeforeRun).toHaveBeenCalledOnce();
      expect(JSON.parse(stdout.output)).toMatchObject({
        success: true,
        result: '{"ok":true}',
        runId: asyncRun.runId,
        executionId: asyncRun.executionId,
      });
    });

    test("sweeps the resources of finished runs before it starts", async () => {
      using _stdout = captureStdout();
      using _stderr = captureStderr();
      using _json = jsonMode();
      const order: string[] = [];
      vi.mocked(sweepBeforeRun).mockImplementation(async () => {
        order.push("sweep");
      });
      vi.mocked(startFunctionAsyncRun).mockImplementation(async () => {
        order.push("start");
        return asyncRun;
      });

      await runAsync();

      expect(order).toEqual(["sweep", "start"]);
    });

    test("waits without a limit and polls every 3s unless told otherwise", async () => {
      using _stdout = captureStdout();
      using _stderr = captureStderr();
      using _json = jsonMode();

      await runAsync();

      expect(awaitFunctionAsyncRun).toHaveBeenCalledWith(
        expect.objectContaining({
          started: asyncRun,
          timeoutMs: Number.POSITIVE_INFINITY,
          pollInterval: 3000,
        }),
      );
    });

    test("waits at most as long as --timeout says, polling as often as --interval says", async () => {
      using _stdout = captureStdout();
      using _stderr = captureStderr();
      using _json = jsonMode();

      await runAsync("--timeout", "30s", "--interval", "500ms");

      expect(awaitFunctionAsyncRun).toHaveBeenCalledWith(
        expect.objectContaining({ timeoutMs: 30_000, pollInterval: 500 }),
      );
    });

    test("refuses a --timeout a timer cannot count, before anything is created", async () => {
      using _stdout = captureStdout();
      using _stderr = captureStderr();
      using _json = jsonMode();

      const result = await runAsync("--timeout", "50000m");

      expect(result.error).toMatchObject({
        code: "WORKFLOW_RUN_TIMEOUT_TOO_LONG",
        command: "function run",
      });
      expect(startFunctionAsyncRun).not.toHaveBeenCalled();
    });

    test("refuses a poll interval longer than a finished run is kept, before anything is created", async () => {
      using _stdout = captureStdout();
      using _stderr = captureStderr();
      using _json = jsonMode();

      const result = await runAsync("--interval", "2m");

      expect(result.error).toMatchObject({
        code: "WORKFLOW_RUN_INTERVAL_TOO_LONG",
        command: "function run",
      });
      expect(startFunctionAsyncRun).not.toHaveBeenCalled();
    });

    test("exits with 1 when the function failed, after printing its logs", async () => {
      vi.mocked(awaitFunctionAsyncRun).mockResolvedValue({
        state: "finished",
        result: { success: false, logs: "partial", result: "", error: "Error: boom" },
      });
      const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
      using stdout = captureStdout();
      using _stderr = captureStderr();
      using _json = jsonMode();

      await runAsync();

      expect(JSON.parse(stdout.output)).toMatchObject({
        success: false,
        logs: "partial",
        error: "Error: boom",
      });
      expect(exit).toHaveBeenCalledWith(1);
    });

    test("stops waiting at --timeout, leaving the run going, and says how to read it and remove its resources", async () => {
      vi.mocked(awaitFunctionAsyncRun).mockResolvedValue({ state: "timedOut" });
      using _argv = tailorArgv(["function", "run", scriptPath, "--async", "-e", ".env"]);
      using _stdout = captureStdout();
      using _stderr = captureStderr();
      using _json = jsonMode();

      const result = await runAsync("--timeout", "1s");

      const envFileArg = `--env-file=${path.resolve(".env")}`;
      expect(result.error).toMatchObject({
        code: "FUNCTION_RUN_WAIT_TIMEOUT",
        suggestion: expect.stringContaining(`tailor function logs exec-1 ${envFileArg}`),
        context: { runId: asyncRun.runId, executionId: asyncRun.executionId },
      });
      expect(result.error).toMatchObject({
        suggestion: expect.stringContaining(`tailor workflow prune ${envFileArg}`),
      });
    });

    test("says how to find the run when Ctrl+C comes before the Platform confirmed the start", async () => {
      let release: (value: typeof asyncRun) => void = () => {};
      vi.mocked(startFunctionAsyncRun).mockReturnValue(
        new Promise((resolve) => {
          release = resolve;
        }),
      );
      const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
      using _stdout = captureStdout();
      using stderr = captureStderr();
      using _json = jsonMode();

      const finished = runAsync();
      await vi.waitFor(() => expect(startFunctionAsyncRun).toHaveBeenCalledTimes(1));
      process.emit("SIGINT");
      release(asyncRun);
      await finished;

      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(130));
      expect(stderr.output).toContain("may be running");
      expect(stderr.output).toContain("tailor workflow prune --include-unlabeled");
    });

    test("reports that the outcome could not be read, with where to read it", async () => {
      vi.mocked(awaitFunctionAsyncRun).mockResolvedValue({
        state: "outcomeUnavailable",
        reason: "the execution of the run was not found",
      });
      using _stdout = captureStdout();
      using _stderr = captureStderr();
      using _json = jsonMode();

      const result = await runAsync();

      expect(result.error).toMatchObject({
        code: "FUNCTION_RUN_OUTCOME_UNAVAILABLE",
        message: expect.stringContaining("the execution of the run was not found"),
        suggestion: expect.stringContaining("tailor function logs exec-1"),
      });
    });
  });

  test("warns that --name is deprecated and points to workflow run --job", async () => {
    using _stdout = captureStdout();
    using stderr = captureStderr();
    using _json = jsonMode();

    await runCommand(
      runFunctionCommand,
      [scriptPath, "--name", "validate-order", "--machine-user", "admin"],
      { deps },
    );

    expect(stderr.output).toContain(
      "`tailor function run --name` is deprecated and will be removed in v3. Use `tailor workflow run <file> --job <name>` instead.",
    );
  });

  test("warns that .start() jobs are skipped when a workflow job runs without --name", async () => {
    vi.mocked(detectFunctionType).mockResolvedValueOnce({
      type: "workflow-job",
      name: "validate-order",
      exportName: "validateOrder",
    });
    using _stdout = captureStdout();
    using stderr = captureStderr();
    using _json = jsonMode();

    await runCommand(runFunctionCommand, [tsScriptPath, "--machine-user", "admin"], { deps });

    expect(stderr.output).toContain(
      'Only the body of workflow job "validate-order" runs, and the jobs it starts with `.start()` do not. Use `tailor workflow run <file> --job <name>` to run them too.',
    );
    expect(stderr.output).not.toContain("--name");
  });

  test("warns once about --name, not again about the workflow job it selects", async () => {
    vi.mocked(detectFunctionType).mockResolvedValueOnce({
      type: "workflow-job",
      name: "validate-order",
      exportName: "validateOrder",
    });
    using _stdout = captureStdout();
    using stderr = captureStderr();
    using _json = jsonMode();

    await runCommand(
      runFunctionCommand,
      [tsScriptPath, "--name", "validate-order", "--machine-user", "admin"],
      { deps },
    );

    expect(stderr.output).toContain("`tailor function run --name` is deprecated");
    expect(stderr.output).not.toContain("do not. Use");
  });

  test("does not warn about workflow jobs when the function is not one", async () => {
    using _stdout = captureStdout();
    using stderr = captureStderr();
    using _json = jsonMode();

    await runCommand(runFunctionCommand, [tsScriptPath, "--machine-user", "admin"], { deps });

    expect(stderr.output).not.toContain("workflow run");
  });

  test("dispatches the deprecated test-run alias to the run command", async () => {
    using stdout = captureStdout();
    using stderr = captureStderr();
    using _json = jsonMode();

    await runCommand(functionCommand, ["test-run", scriptPath, "--machine-user", "admin"], {
      deps,
    });

    expect(JSON.parse(stdout.output)).toMatchObject({ success: true });
    expect(stderr.output).toContain("`tailor function test-run` is deprecated");
  });

  test("bundles the script with the temporal option of the config's kyselyTypePlugin", async () => {
    const loaded = await loadConfigFile();
    vi.mocked(loadConfigFile).mockResolvedValueOnce({
      ...loaded,
      plugins: definePlugins(kyselyTypePlugin({ distPath: "./db.ts", temporal: true })),
    });
    using _stdout = captureStdout();
    using _stderr = captureStderr();
    using _json = jsonMode();

    await runCommand(runFunctionCommand, [tsScriptPath, "--machine-user", "admin"], { deps });

    expect(bundleForRun).toHaveBeenCalledWith(expect.objectContaining({ kyselyTemporal: true }));
  });

  test("bundles the script with the bundle settings that deploy resolves from the config", async () => {
    const loaded = await loadConfigFile();
    if (loaded.kind !== "config") throw new Error("expected an app config");
    const config = {
      ...loaded.config,
      buildOptions: {
        inlineSourcemap: false,
        inlineSourcemapDependencySources: ["some-lib"],
        inlineSourcemapProjectSources: { exclude: ["generated/**"] },
        logLevel: "warn" as const,
        treeshake: { propertyReadSideEffects: false as const },
      },
      defaultDateRepresentation: "temporal" as const,
    };
    vi.mocked(loadConfigFile).mockResolvedValueOnce({ ...loaded, config });
    using _stdout = captureStdout();
    using _stderr = captureStderr();
    using _json = jsonMode();

    await runCommand(runFunctionCommand, [tsScriptPath, "--machine-user", "admin"], { deps });

    expect(bundleForRun).toHaveBeenCalledWith(expect.objectContaining(bundleSettingsOf(config)));
  });

  test("verifies the schema snapshot of a scaffolded script before executing", async () => {
    const sidecar = { snapshotPath: "/tmp/db.snapshot.json", snapshot: { namespace: "tailordb" } };
    vi.mocked(loadScriptSchemaSnapshot).mockReturnValueOnce(sidecar as never);
    using stdout = captureStdout();
    using _stderr = captureStderr();
    using _json = jsonMode();

    await runCommand(runFunctionCommand, [tsScriptPath, "--machine-user", "admin"], { deps });

    expect(verifyScriptSchemaSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({ sidecar, workspaceId: testWorkspaceId }),
    );
    expect(JSON.parse(stdout.output)).toMatchObject({ success: true });
    const { allowSchemaDriftCommand } = vi.mocked(verifyScriptSchemaSnapshot).mock.calls[0]![0];
    expect(allowSchemaDriftCommand?.(["--workspace-id=ws-1"])).toBe(
      `\`tailor function run ${tsScriptPath} --allow-schema-drift --workspace-id=ws-1\``,
    );
  });

  test("refuses to run when the schema snapshot check reports drift", async () => {
    vi.mocked(loadScriptSchemaSnapshot).mockReturnValueOnce({
      snapshotPath: "/tmp/db.snapshot.json",
      snapshot: { namespace: "tailordb" },
    } as never);
    vi.mocked(verifyScriptSchemaSnapshot).mockRejectedValueOnce(new Error("Schema drift detected"));
    using _stdout = captureStdout();
    using _stderr = captureStderr();
    using _json = jsonMode();

    const result = await runCommand(runFunctionCommand, [tsScriptPath, "--machine-user", "admin"], {
      deps,
    });

    expect(result.success).toBe(false);
    expect(result.error?.message).toMatch(/Schema drift detected/);
    expect(executeScriptReportingStart).not.toHaveBeenCalled();
  });

  test("skips the schema snapshot check with --allow-schema-drift, even when the sidecar cannot be loaded", async () => {
    fs.writeFileSync(path.join(path.dirname(tsScriptPath), "db.snapshot.json"), "{broken");
    vi.mocked(loadScriptSchemaSnapshot).mockImplementation(() => {
      throw new Error("Failed to parse schema snapshot");
    });
    using stdout = captureStdout();
    using stderr = captureStderr();
    using _json = jsonMode();

    await runCommand(
      runFunctionCommand,
      [tsScriptPath, "--machine-user", "admin", "--allow-schema-drift"],
      { deps },
    );

    expect(loadScriptSchemaSnapshot).not.toHaveBeenCalled();
    expect(verifyScriptSchemaSnapshot).not.toHaveBeenCalled();
    expect(stderr.output).toContain("Skipping the schema snapshot check");
    expect(JSON.parse(stdout.output)).toMatchObject({ success: true });
  });

  test("tells machine user resolution that a TAILOR_PLATFORM_MACHINE_USER_NAME without --machine-user came from the env", async () => {
    vi.stubEnv("TAILOR_PLATFORM_MACHINE_USER_NAME", "env-bot");
    platformLoginForTest({ profiles: { dev: PINNED_PROFILE } });
    using _argv = tailorArgv(["function", "run", scriptPath, "--profile", "dev"]);
    using _stdout = captureStdout();
    using _stderr = captureStderr();
    using _json = jsonMode();

    const result = await runCommand(runFunctionCommand, [scriptPath, "--profile", "dev"], { deps });

    expect(result.error).toMatchObject({
      code: "PROFILE_MACHINE_USER_OVERRIDE_DENIED",
      details: expect.stringContaining(
        "via the TAILOR_PLATFORM_MACHINE_USER_NAME environment variable",
      ),
    });
  });

  test("resolveFunctionRunTarget takes a machine user given to it as an option, whatever argv and the env hold", async () => {
    vi.stubEnv("TAILOR_PLATFORM_MACHINE_USER_NAME", "env-bot");
    platformLoginForTest({ profiles: { dev: PINNED_PROFILE } });
    using _argv = tailorArgv(["function", "run", scriptPath]);

    await expect(
      resolveFunctionRunTarget(deps, {
        file: scriptPath,
        machineUser: "env-bot",
        profile: "dev",
        allowSchemaDrift: false,
      }),
    ).rejects.toMatchObject({
      code: "PROFILE_MACHINE_USER_OVERRIDE_DENIED",
      details: 'This profile fixes the machine user to "pinned-bot" for application-data commands.',
    });
  });

  test("resolveFunctionRunTarget prints nothing while it checks the schema snapshot, and reports the type definitions and the check", async () => {
    const sidecar = { snapshotPath: "/tmp/db.snapshot.json", snapshot: { namespace: "tailordb" } };
    vi.mocked(loadScriptSchemaSnapshot).mockReturnValueOnce(sidecar as never);
    const typeDefinitions = { written: true, path: "/proj/tailor.d.ts" } as const;
    vi.mocked(verifyScriptSchemaSnapshot).mockImplementationOnce(async (options) => {
      options.onTypeDefinitions?.(typeDefinitions);
    });
    const events: unknown[] = [];
    using stdout = captureStdout();
    using stderr = captureStderr();

    await resolveFunctionRunTarget(
      deps,
      { file: tsScriptPath, machineUser: "admin", allowSchemaDrift: false },
      { report: (event) => events.push(event) },
    );

    expect(stdout.output).toBe("");
    expect(stderr.output).toBe("");
    expect(events).toEqual([
      { type: "schemaSnapshotCheckStarted" },
      { type: "typeDefinitionsGenerated", typeDefinitions },
    ]);
  });

  test("resolveFunctionRunTarget reports a skipped schema snapshot check instead of warning", async () => {
    fs.writeFileSync(path.join(path.dirname(tsScriptPath), "db.snapshot.json"), "{}");
    const events: unknown[] = [];
    using stdout = captureStdout();
    using stderr = captureStderr();

    await resolveFunctionRunTarget(
      deps,
      { file: tsScriptPath, machineUser: "admin", allowSchemaDrift: true },
      { report: (event) => events.push(event) },
    );

    expect(stdout.output).toBe("");
    expect(stderr.output).toBe("");
    expect(events).toEqual([{ type: "schemaSnapshotCheckSkipped" }]);
  });

  test("prints the schema snapshot check and the type definitions it generated", async () => {
    const sidecar = { snapshotPath: "/tmp/db.snapshot.json", snapshot: { namespace: "tailordb" } };
    vi.mocked(loadScriptSchemaSnapshot).mockReturnValueOnce(sidecar as never);
    vi.mocked(verifyScriptSchemaSnapshot).mockImplementationOnce(async (options) => {
      options.onTypeDefinitions?.({ written: true, path: path.resolve("tailor.d.ts") });
    });
    using _stdout = captureStdout();
    using stderr = captureStderr();
    using _json = jsonMode(false);

    await runCommand(runFunctionCommand, [tsScriptPath, "--machine-user", "admin"], { deps });

    expect(stderr.output).toContain(
      "ℹ Checking the script's schema snapshot for drift...\n\nGenerated type definitions: tailor.d.ts\n",
    );
  });

  test("forwards the --machine-user flag to machine user resolution and uses the resolved name", async () => {
    using _stdout = captureStdout();
    using _stderr = captureStderr();
    using _json = jsonMode();

    await runCommand(runFunctionCommand, [scriptPath, "--machine-user", "flag-bot"], { deps });

    expect(client.getAuthMachineUser).toHaveBeenCalledWith(
      expect.objectContaining({ name: "flag-bot" }),
    );
  });

  test("keeps the wording of an invalid --arg error", async () => {
    using _stdout = captureStdout();
    using _stderr = captureStderr();
    using _json = jsonMode();

    const result = await runCommand(runFunctionCommand, [scriptPath, "--arg", "{broken"]);

    expect(result.error).toMatchObject({ code: "FUNCTION_ARG_INVALID" });
    expect(result.error?.message).toMatch(/^Invalid --arg JSON: /);
  });

  test("warns that --arg is ignored by a resolver without input, even when it is {}", async () => {
    vi.mocked(detectFunctionType).mockResolvedValueOnce({
      type: "resolver",
      name: "noInput",
      hasInput: false,
    });
    using _stdout = captureStdout();
    using stderr = captureStderr();
    using _json = jsonMode();

    await runCommand(runFunctionCommand, [tsScriptPath, "--arg", "{}"], { deps });

    expect(stderr.output).toContain(
      '--arg is ignored because this resolver has no input schema. Define "input" in your resolver to use --arg.',
    );
  });

  describe("--arg-file", () => {
    test("passes the file's JSON to the function", async () => {
      const argFile = path.join(path.dirname(scriptPath), "arg.json");
      fs.writeFileSync(argFile, '{"a":1,"b":2}');
      using _stdout = captureStdout();
      using _stderr = captureStderr();
      using _json = jsonMode();

      await runCommand(runFunctionCommand, [scriptPath, "--arg-file", argFile], { deps });

      expect(executeScriptReportingStart).toHaveBeenCalledWith(
        expect.objectContaining({ arg: { a: 1, b: 2 } }),
      );
    });

    test("is rejected together with --arg before the config is loaded", async () => {
      const argFile = path.join(path.dirname(scriptPath), "arg.json");
      fs.writeFileSync(argFile, "{}");
      using _stdout = captureStdout();
      using _stderr = captureStderr();
      using _json = jsonMode();

      const result = await runCommand(runFunctionCommand, [
        scriptPath,
        "--arg",
        "{}",
        "--arg-file",
        argFile,
      ]);

      expect(result.error).toMatchObject({ code: "FUNCTION_RUN_OPTIONS_CONFLICT" });
      expect(loadConfigFile).not.toHaveBeenCalled();
    });

    test("rejects a file that is not valid JSON before the config is loaded", async () => {
      const argFile = path.join(path.dirname(scriptPath), "arg.json");
      fs.writeFileSync(argFile, "{broken");
      using _stdout = captureStdout();
      using _stderr = captureStderr();
      using _json = jsonMode();

      const result = await runCommand(runFunctionCommand, [scriptPath, "--arg-file", argFile]);

      expect(result.error).toMatchObject({ code: "FUNCTION_ARG_INVALID" });
      expect(result.error?.message).toContain("arg.json");
      expect(loadConfigFile).not.toHaveBeenCalled();
    });

    test("rejects a path it cannot read as a file", async () => {
      const argDir = path.join(path.dirname(scriptPath), "args");
      fs.mkdirSync(argDir);
      using _stdout = captureStdout();
      using _stderr = captureStderr();
      using _json = jsonMode();

      const result = await runCommand(runFunctionCommand, [scriptPath, "--arg-file", argDir]);

      expect(result.error).toMatchObject({ code: "FUNCTION_ARG_FILE_UNREADABLE" });
      expect(result.error?.message).toContain(argDir);
    });

    test("rejects a missing file, naming it", async () => {
      const argFile = path.join(path.dirname(scriptPath), "missing.json");
      using _stdout = captureStdout();
      using _stderr = captureStderr();
      using _json = jsonMode();

      const result = await runCommand(runFunctionCommand, [scriptPath, "--arg-file", argFile]);

      expect(result.error).toMatchObject({ code: "FILE_NOT_FOUND" });
      expect(result.error?.message).toContain(argFile);
    });

    test("warns that the file is ignored for a resolver without input", async () => {
      vi.mocked(detectFunctionType).mockResolvedValueOnce({
        type: "resolver",
        name: "noInput",
        hasInput: false,
      });
      const argFile = path.join(path.dirname(tsScriptPath), "arg.json");
      fs.writeFileSync(argFile, '{"a":1}');
      using _stdout = captureStdout();
      using stderr = captureStderr();
      using _json = jsonMode();

      await runCommand(runFunctionCommand, [tsScriptPath, "--arg-file", argFile], { deps });

      expect(stderr.output).toMatch(
        /arg\.json is ignored because this resolver has no input schema/,
      );
      expect(executeScriptReportingStart).toHaveBeenCalledWith(
        expect.objectContaining({ arg: undefined }),
      );
    });
  });

  describe("--watch", () => {
    test("hands the function and argument options to the watch instead of running once", async () => {
      using _stdout = captureStdout();
      using _stderr = captureStderr();
      using _json = jsonMode();

      await runCommand(runFunctionCommand, [tsScriptPath, "--watch", "--arg", '{"a":1}'], { deps });

      expect(startFunctionRunWatch).toHaveBeenCalledWith(
        expect.objectContaining({
          target: expect.objectContaining({ filePath: tsScriptPath }),
          argFile: undefined,
          initialArg: { a: 1 },
        }),
      );
      expect(executeScriptReportingStart).not.toHaveBeenCalled();
    });

    test("leaves a malformed argument file to each run, but rejects a missing one", async () => {
      const argFile = path.join(path.dirname(tsScriptPath), "arg.json");
      fs.writeFileSync(argFile, "{broken");
      using _stdout = captureStdout();
      using _stderr = captureStderr();
      using _json = jsonMode();

      await runCommand(runFunctionCommand, [tsScriptPath, "--watch", "--arg-file", argFile], {
        deps,
      });
      const missing = await runCommand(runFunctionCommand, [
        tsScriptPath,
        "--watch",
        "--arg-file",
        path.join(path.dirname(tsScriptPath), "missing.json"),
      ]);

      expect(startFunctionRunWatch).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ argFile }),
      );
      expect(missing.error).toMatchObject({ code: "FILE_NOT_FOUND" });
    });

    test("rejects an invalid --arg before the watch starts", async () => {
      using _stdout = captureStdout();
      using _stderr = captureStderr();
      using _json = jsonMode();

      const result = await runCommand(runFunctionCommand, [
        tsScriptPath,
        "--watch",
        "--arg",
        "{broken",
      ]);

      expect(result.error).toMatchObject({ code: "FUNCTION_ARG_INVALID" });
      expect(startFunctionRunWatch).not.toHaveBeenCalled();
    });
  });
});

describe("resolveFunctionRunTarget", () => {
  test("rejects a function file that does not exist before loading the config, naming it", async () => {
    await expect(
      resolveFunctionRunTarget(fakeCliDeps(), {
        file: "/nonexistent/fn.ts",
        allowSchemaDrift: false,
      }),
    ).rejects.toMatchObject({
      code: "FILE_NOT_FOUND",
      message: "File not found: /nonexistent/fn.ts",
    });
    expect(loadConfigFile).not.toHaveBeenCalled();
  });
});
