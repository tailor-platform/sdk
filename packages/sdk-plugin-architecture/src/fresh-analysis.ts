import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import { fileURLToPath } from "node:url";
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
}

const SNIPPET_LINES = 3;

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
 * mix into it. Settles only after the child has exited, also when the signal aborts it.
 * @param options - CLI entry, config path and abort signal
 * @returns The application graph the child wrote
 */
export async function analyzeInChildProcess(options: FreshAnalysisOptions = {}): Promise<AppGraph> {
  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), "tailor-architecture-"));
  const outputFile = path.join(outputDir, "graph.json");
  const args = [options.cliEntry ?? CLI_ENTRY, "export", "--json", "-o", outputFile];
  if (options.configPath) args.push("--config", options.configPath);
  try {
    return await new Promise<AppGraph>((resolve, reject) => {
      const child = spawn(process.execPath, args, {
        cwd: process.cwd(),
        env: process.env,
        stdio: ["ignore", "ignore", "pipe"],
        ...(options.signal ? { signal: options.signal } : {}),
      });
      let stderr = "";
      child.stderr.setEncoding("utf8");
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
