import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import { fileURLToPath } from "node:url";
import { startWithDeadline } from "@tailor-platform/shared/child-deadline";
import { exportFailureMessage } from "@tailor-platform/shared/export-failure";
import * as path from "pathe";
import type { AppGraph } from "@tailor-platform/sdk/cli";

const CLI_ENTRY = fileURLToPath(new URL("../bin/cli.mjs", import.meta.url));

export interface FreshAnalysisOptions {
  /** CLI script run as `<cliEntry> export --json -o <file>`; defaults to this package's CLI. */
  cliEntry?: string;
  configPath?: string;
  /** Stops the analysis child when it aborts. */
  signal?: AbortSignal;
  /** Stops the analysis child and fails the analysis once it runs this long; 5 minutes by default. */
  timeoutMs?: number;
}

const SNIPPET_LINES = 3;
const ANALYSIS_TIMEOUT_MS = 300_000;

function readOutput(file: string): string {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

/**
 * Analyze the project in a fresh child process running `export --json`, so every call
 * sees the current files instead of modules cached by a long-running process. The child
 * writes the graph to a temporary file, so what the project's own modules print does not
 * mix into it. Settles only after the child has exited, also when the signal or the deadline
 * aborts it.
 * @param options - CLI entry, config path, abort signal and deadline
 * @returns The application graph the child wrote
 */
export async function analyzeInChildProcess(options: FreshAnalysisOptions = {}): Promise<AppGraph> {
  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), "tailor-architecture-"));
  const outputFile = path.join(outputDir, "graph.json");
  const args = [options.cliEntry ?? CLI_ENTRY, "export", "--json", "-o", outputFile];
  if (options.configPath) args.push("--config", options.configPath);
  const timeoutMs = options.timeoutMs ?? ANALYSIS_TIMEOUT_MS;
  try {
    return await new Promise<AppGraph>((resolve, reject) => {
      const { child, timedOut } = startWithDeadline(
        (signal) =>
          spawn(process.execPath, args, {
            cwd: process.cwd(),
            env: process.env,
            stdio: ["ignore", "ignore", "pipe"],
            signal,
          }),
        { signal: options.signal, timeoutMs },
      );
      let stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
      });
      let failure: Error | undefined;
      child.on("error", (error) => {
        const reason = timedOut()
          ? new Error(
              `Analysis did not finish within ${timeoutMs / 1000} seconds. Check that the config file and every file it imports or lists finish loading.`,
            )
          : error;
        if (child.pid === undefined) reject(reason);
        else failure = reason;
      });
      child.on("close", (code, signal) => {
        if (failure) {
          reject(failure);
          return;
        }
        if (code !== 0) {
          reject(new Error(exportFailureMessage(stderr) ?? signal ?? `exit code ${code}`));
          return;
        }
        const output = readOutput(outputFile);
        try {
          resolve(JSON.parse(output) as AppGraph);
        } catch {
          const head = output.split(/\r?\n/).slice(0, SNIPPET_LINES).join("\n");
          reject(new Error(`Failed to parse the architecture export JSON output:\n${head}`));
        }
      });
    });
  } finally {
    fs.rmSync(outputDir, { recursive: true, force: true });
  }
}
