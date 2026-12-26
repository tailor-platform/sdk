import { type ChildProcess, spawn, type StdioOptions } from "node:child_process";
import { CLIError } from "#/cli/errors/errors";
import type { PluginExecOptions, PluginExecResult } from "#/plugin/types";

const STDERR_TAIL_LINES = 20;
const KILL_AFTER_MS = 5_000;

function stdioFor(output: NonNullable<PluginExecOptions["output"]>): StdioOptions {
  if (output === "capture") return ["ignore", "pipe", "pipe"];
  if (output === "ignore") return "ignore";
  return ["ignore", process.stderr, process.stderr];
}

/** How the deploy whose hook runs a command stops it. */
export interface PluginCommandControl {
  /** Ends the command when it aborts */
  signal?: AbortSignal | undefined;
  /**
   * Run the command in a process group of its own, so that stopping it also ends the processes it
   * started. The terminal's Ctrl-C then does not reach it, so the caller has to abort `signal`.
   */
  ownGroup?: boolean | undefined;
}

type StopSignal = "SIGTERM" | "SIGKILL";

const groups = new Set<number>();

function killGroups(): void {
  for (const pid of groups) killGroup(pid, "SIGKILL");
}

function killGroup(pid: number, signal: StopSignal): void {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    // ESRCH: every process of the group ended. macOS reports EPERM while they wait to be reaped.
    if (!["ESRCH", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
}

function trackGroup(pid: number): () => void {
  if (groups.size === 0) process.on("exit", killGroups);
  groups.add(pid);
  return () => {
    groups.delete(pid);
    if (groups.size === 0) process.off("exit", killGroups);
  };
}

function stopCommand(child: ChildProcess, ownGroup: boolean, onKilled?: () => void): void {
  const { pid } = child;
  if (pid === undefined) return;
  if (process.platform === "win32") {
    spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" }).on("error", () => {});
    return;
  }
  const kill = (signal: StopSignal) => (ownGroup ? killGroup(pid, signal) : child.kill(signal));
  kill("SIGTERM");
  setTimeout(() => {
    kill("SIGKILL");
    // A process it started may keep these open, and the command settles only once they are closed.
    child.stdout?.destroy();
    child.stderr?.destroy();
    onKilled?.();
  }, KILL_AFTER_MS).unref();
}

/**
 * Run a shell command for a plugin hook.
 * @param command - Shell command to run
 * @param options - Working directory, added environment variables, and output handling
 * @param control - How the command is stopped
 * @returns Captured stdout and stderr, empty unless output is captured
 */
export function execPluginCommand(
  command: string,
  options: PluginExecOptions,
  control: PluginCommandControl = {},
): Promise<PluginExecResult> {
  const { workingDir, env, output = "stream" } = options;
  const { signal } = control;
  const ownGroup = control.ownGroup === true && process.platform !== "win32";
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const child = spawn(command, {
      shell: true,
      cwd: workingDir,
      env: { ...process.env, ...env },
      stdio: stdioFor(output),
      detached: ownGroup,
    });
    const untrack = ownGroup && child.pid !== undefined ? trackGroup(child.pid) : undefined;
    let stopping = false;
    const stop = () => {
      stopping = true;
      stopCommand(child, ownGroup, untrack);
    };
    signal?.addEventListener("abort", stop, { once: true });
    const settle = () => {
      signal?.removeEventListener("abort", stop);
      if (!stopping) untrack?.();
    };
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", (error) => {
      settle();
      reject(
        CLIError({
          code: "PLUGIN_COMMAND_START_FAILED",
          message: `Failed to start command: ${command} (working directory: ${workingDir}): ${error.message}`,
          cause: error,
        }),
      );
    });
    child.once("close", (code, endedBy) => {
      settle();
      if (code === 0) {
        resolve({ stdout, stderr });
        return;
      }
      const tail = stderr.trimEnd().split("\n").slice(-STDERR_TAIL_LINES).join("\n");
      reject(
        CLIError({
          code: "PLUGIN_COMMAND_FAILED",
          message: `Command failed: ${command} (working directory: ${workingDir}, exit code: ${code}${endedBy ? `, signal: ${endedBy}` : ""})${tail ? `\n${tail}` : ""}`,
        }),
      );
    });
  });
}
