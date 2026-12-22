import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

const DEFAULT_MAX_OUTPUT = 200_000;
const DEFAULT_KILL_AFTER_MS = 10_000;

export interface SeedApplyProcessInput {
  args: string[];
  env: NodeJS.ProcessEnv;
  entry?: string;
  cwd?: string;
  signal?: AbortSignal;
  killAfterMs?: number;
  maxOutput?: number;
}

export interface SeedApplyProcessResult {
  exitCode: number | null;
  output: string;
}

const seedCliEntry = fileURLToPath(new URL("../bin/cli.mjs", import.meta.url));

/**
 * Run `tailor-seed` as a child process and collect what it printed.
 * @param input - Arguments and the whole environment of the process
 * @returns The exit code and the output with colors removed, cut to its last part when long
 */
export function runSeedApplyProcess(input: SeedApplyProcessInput): Promise<SeedApplyProcessResult> {
  const maxOutput = input.maxOutput ?? DEFAULT_MAX_OUTPUT;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [input.entry ?? seedCliEntry, ...input.args], {
      cwd: input.cwd ?? process.cwd(),
      env: { ...input.env, NO_COLOR: "1", FORCE_COLOR: "0" },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
      windowsHide: true,
      signal: input.signal,
    });
    let output = "";
    const collect = (chunk: string) => {
      output = (output + chunk).slice(-maxOutput);
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.on("error", (error) => {
      if (input.signal?.aborted) return;
      reject(error);
    });
    let killTimer: NodeJS.Timeout | undefined;
    const forceKill = () => {
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    const armForceKill = () => {
      killTimer = setTimeout(forceKill, input.killAfterMs ?? DEFAULT_KILL_AFTER_MS);
    };
    if (input.signal?.aborted) armForceKill();
    else input.signal?.addEventListener("abort", armForceKill, { once: true });
    const stopWithParent = () => {
      child.kill();
    };
    process.once("exit", stopWithParent);
    child.on("close", (exitCode) => {
      process.off("exit", stopWithParent);
      input.signal?.removeEventListener("abort", armForceKill);
      clearTimeout(killTimer);
      resolve({ exitCode, output: stripVTControlCharacters(output) });
    });
  });
}
