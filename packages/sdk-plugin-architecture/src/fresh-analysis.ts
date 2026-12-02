import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { AppGraph } from "@tailor-platform/sdk/cli";

const CLI_ENTRY = fileURLToPath(new URL("../bin/cli.mjs", import.meta.url));

export interface FreshAnalysisOptions {
  /** CLI script run as `<cliEntry> export --json`; defaults to this package's CLI. */
  cliEntry?: string;
  configPath?: string;
  /** Stops the analysis child when it aborts. */
  signal?: AbortSignal;
}

/**
 * Read the failure the CLI reported on stderr: the message, details and suggestion of the
 * JSON error envelope on its last line, or the whole output when there is no envelope.
 * @param stderr - Standard error of the export child
 * @returns The failure text, or undefined when stderr is empty
 */
export function freshAnalysisFailureMessage(stderr: string): string | undefined {
  const output = stderr.trim();
  if (!output) return undefined;
  let envelope: unknown;
  try {
    envelope = JSON.parse(output.split(/\r?\n/).at(-1) ?? "");
  } catch {
    return output;
  }
  const error = (
    envelope as { error?: { message?: unknown; details?: unknown; suggestion?: unknown } } | null
  )?.error;
  if (typeof error?.message !== "string") return output;
  return [error.message, error.details, error.suggestion]
    .filter((part): part is string => typeof part === "string")
    .join("\n");
}

/**
 * Analyze the project in a fresh child process running `export --json`, so every call
 * sees the current files instead of modules cached by a long-running process. Settles only
 * after the child has exited, also when the signal aborts it.
 * @param options - CLI entry, config path and abort signal
 * @returns The application graph the child printed
 */
export async function analyzeInChildProcess(options: FreshAnalysisOptions = {}): Promise<AppGraph> {
  const args = [options.cliEntry ?? CLI_ENTRY, "export", "--json"];
  if (options.configPath) args.push("--config", options.configPath);
  return await new Promise<AppGraph>((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: process.cwd(),
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
      ...(options.signal ? { signal: options.signal } : {}),
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    let failure: Error | undefined;
    child.on("error", (error) => {
      if (child.pid === undefined) reject(error);
      else failure = error;
    });
    child.on("close", (code, signal) => {
      if (failure) {
        reject(failure);
        return;
      }
      if (code !== 0) {
        reject(new Error(freshAnalysisFailureMessage(stderr) ?? signal ?? `exit code ${code}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout) as AppGraph);
      } catch {
        reject(new Error("Failed to parse the architecture export JSON output."));
      }
    });
  });
}
