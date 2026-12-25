import { fstatSync, readFileSync } from "node:fs";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { aroundEach, beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { execPluginCommand, type PluginCommandControl } from "./plugin-exec";
import type { PluginExecOptions } from "#/plugin/types";

let dir: string;
aroundEach(async (runTest) => {
  using tmp = tempDir("plugin-exec-");
  dir = tmp.dir;
  await runTest();
});

const node = (code: string) => `node -e ${JSON.stringify(code)}`;

describe("execPluginCommand", () => {
  test("runs the command in the working directory with the added environment variables", async () => {
    const result = await execPluginCommand(
      node("process.stdout.write(process.cwd() + '|' + process.env.PLUGIN_EXEC_VALUE)"),
      { workingDir: dir, env: { PLUGIN_EXEC_VALUE: "added" }, output: "capture" },
    );
    expect(result.stdout).toBe(`${dir}|added`);
  });

  test("returns stdout and stderr separately when capturing output", async () => {
    await expect(
      execPluginCommand(node("process.stdout.write('out'); process.stderr.write('err')"), {
        workingDir: dir,
        output: "capture",
      }),
    ).resolves.toEqual({ stdout: "out", stderr: "err" });
  });

  test("returns empty output when output is ignored", async () => {
    await expect(
      execPluginCommand(node("process.stdout.write('out'); process.stderr.write('err')"), {
        workingDir: dir,
        output: "ignore",
      }),
    ).resolves.toEqual({ stdout: "", stderr: "" });
  });

  test("reports the command, working directory, and exit code when the command fails", async () => {
    const command = node("process.exit(7)");
    await expect(execPluginCommand(command, { workingDir: dir })).rejects.toMatchObject({
      code: "PLUGIN_COMMAND_FAILED",
      message: `Command failed: ${command} (working directory: ${dir}, exit code: 7)`,
    });
  });

  test("includes the captured stderr in the failure", async () => {
    await expect(
      execPluginCommand(node("process.stderr.write('first\\nlast'); process.exit(1)"), {
        workingDir: dir,
        output: "capture",
      }),
    ).rejects.toThrow(/exit code: 1\)\nfirst\nlast$/);
  });

  test("reports a working directory that does not exist", async () => {
    const missing = path.join(dir, "missing");
    await expect(execPluginCommand("true", { workingDir: missing })).rejects.toMatchObject({
      code: "PLUGIN_COMMAND_START_FAILED",
      message: expect.stringContaining(`working directory: ${missing}`),
    });
  });
});

const isRunning = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe.skipIf(process.platform === "win32")("a command of a deploy that stops", () => {
  let exitListeners: number;

  beforeEach(() => {
    exitListeners = process.listenerCount("exit");
    return () => void vi.useRealTimers();
  });

  /**
   * Start a shell command that starts a process of its own, and return once both run.
   * @param options - How the command is stopped and where its output goes
   * @param trap - JavaScript the inner process runs first
   * @returns Process ID of the inner process, and the error the command settles with
   */
  async function startNested(
    options: PluginCommandControl & Pick<PluginExecOptions, "output">,
    trap = "",
  ) {
    const { output, ...control } = options;
    const pidFile = path.join(dir, "pid");
    const nested = node(
      `${trap}require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`,
    );
    const command = execPluginCommand(`${nested} & wait`, { workingDir: dir, output }, control);
    const settled = command.catch((error: unknown) => error);
    await vi.waitFor(() => expect(readFileSync(pidFile, "utf8")).not.toBe(""), { timeout: 10_000 });
    const pid = Number(readFileSync(pidFile, "utf8"));
    onTestFinished(() => {
      if (isRunning(pid)) process.kill(pid, "SIGKILL");
    });
    return { pid, settled };
  }

  test("ends with every process it started", async () => {
    const stop = new AbortController();
    const { pid, settled } = await startNested({ signal: stop.signal, ownGroup: true });
    vi.useFakeTimers({ toFake: ["setTimeout"] });

    stop.abort(new Error("lost the lock"));

    await expect(settled).resolves.toMatchObject({ code: "PLUGIN_COMMAND_FAILED" });
    await vi.waitFor(() => expect(isRunning(pid)).toBe(false));
    vi.advanceTimersByTime(5_000);
    expect(process.listenerCount("exit")).toBe(exitListeners);
  });

  test("is killed when it does not end within 5 seconds", async () => {
    const stop = new AbortController();
    const { pid, settled } = await startNested(
      { signal: stop.signal, ownGroup: true },
      "process.on('SIGTERM', () => {}); ",
    );
    vi.useFakeTimers({ toFake: ["setTimeout"] });

    stop.abort(new Error("lost the lock"));
    await settled;
    expect(isRunning(pid)).toBe(true);
    expect(process.listenerCount("exit")).toBe(exitListeners + 1);
    vi.advanceTimersByTime(5_000);
    expect(process.listenerCount("exit")).toBe(exitListeners);

    await vi.waitFor(() => expect(isRunning(pid)).toBe(false));
  });

  test("settles within 5 seconds although a process it started keeps its output open", async () => {
    const stop = new AbortController();
    const { pid, settled } = await startNested({ signal: stop.signal, output: "capture" });
    vi.useFakeTimers({ toFake: ["setTimeout"] });

    stop.abort(new Error("lost the lock"));
    vi.advanceTimersByTime(5_000);

    await expect(settled).resolves.toMatchObject({ code: "PLUGIN_COMMAND_FAILED" });
    expect(isRunning(pid)).toBe(true);
  });

  test("goes with the process when it exits", async () => {
    const { pid, settled } = await startNested({ ownGroup: true });
    const [onExit] = process.listeners("exit").slice(-1);

    onExit?.(1);

    await settled;
    await vi.waitFor(() => expect(isRunning(pid)).toBe(false));
    expect(process.listenerCount("exit")).toBe(exitListeners);
  });

  test("is not killed with the process once it ended", async () => {
    await execPluginCommand("true", { workingDir: dir }, { ownGroup: true });

    expect(process.listenerCount("exit")).toBe(exitListeners);
  });

  test("does not start once the deploy stopped", async () => {
    const reason = new Error("lost the lock");

    await expect(
      execPluginCommand("true", { workingDir: dir }, { signal: AbortSignal.abort(reason) }),
    ).rejects.toBe(reason);
  });
});

test("streams command output to stderr so stdout stays clean for JSON results", async () => {
  const { dev, ino } = fstatSync(2);
  const sameAsParentStderr = (fd: number) =>
    `fs.fstatSync(${fd}).dev === ${dev} && fs.fstatSync(${fd}).ino === ${ino}`;
  await expect(
    execPluginCommand(
      node(
        `const fs = require("node:fs"); process.exit(${sameAsParentStderr(1)} && ${sameAsParentStderr(2)} ? 0 : 3)`,
      ),
      { workingDir: dir },
    ),
  ).resolves.toEqual({ stdout: "", stderr: "" });
});
