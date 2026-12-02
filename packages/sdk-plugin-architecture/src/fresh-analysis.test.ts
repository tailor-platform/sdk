import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "pathe";
import { aroundEach, describe, expect, test, vi } from "vitest";
import { analyzeInChildProcess, freshAnalysisFailureMessage } from "./fresh-analysis";

describe("freshAnalysisFailureMessage", () => {
  test("reads the message, details and suggestion of the JSON error envelope on the last line", () => {
    const stderr = [
      'Bundling 1 files for "api"',
      JSON.stringify({
        error: {
          code: "UNEXPECTED_ERROR",
          message: "Build failed with 1 error:\nresolvers/broken.ts:7:33",
          suggestion: "Fix the import",
        },
      }),
    ].join("\n");

    expect(freshAnalysisFailureMessage(stderr)).toBe(
      "Build failed with 1 error:\nresolvers/broken.ts:7:33\nFix the import",
    );
  });

  test("falls back to the whole output when the last line is not an error envelope", () => {
    expect(freshAnalysisFailureMessage("node: bad option\n")).toBe("node: bad option");
  });

  test("returns undefined for empty output", () => {
    expect(freshAnalysisFailureMessage("\n")).toBeUndefined();
  });
});

describe("analyzeInChildProcess", () => {
  let tempDir: string;

  aroundEach(async (runTest) => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "architecture-analysis-"));
    await runTest();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function script(name: string, source: string): string {
    const file = path.join(tempDir, name);
    fs.writeFileSync(file, source);
    return file;
  }

  function isRunning(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  test("returns the graph the child prints on stdout, ignoring its progress on stderr", async () => {
    const graph = { version: 1, app: { name: "app" }, nodes: [], edges: [] };
    const cliEntry = script(
      "export.mjs",
      `process.stderr.write("Bundling\\n");\nprocess.stdout.write(${JSON.stringify(JSON.stringify(graph))});\n`,
    );

    expect(await analyzeInChildProcess({ cliEntry })).toEqual(graph);
  });

  test("passes the export command and the config path to the child", async () => {
    const cliEntry = script(
      "export.mjs",
      "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n",
    );

    expect(await analyzeInChildProcess({ cliEntry, configPath: "app/tailor.config.ts" })).toEqual([
      "export",
      "--json",
      "--config",
      "app/tailor.config.ts",
    ]);
  });

  test("rejects with the error the child reported, not its exit code", async () => {
    const cliEntry = script(
      "export.mjs",
      `process.stderr.write(${JSON.stringify(`${JSON.stringify({ error: { message: "Build failed: resolvers/a.ts" } })}\n`)});\nprocess.exit(1);\n`,
    );

    await expect(analyzeInChildProcess({ cliEntry })).rejects.toThrow(
      /^Build failed: resolvers\/a\.ts$/,
    );
  });

  test("stops the child when the signal aborts", async () => {
    const pidFile = path.join(tempDir, "pid");
    const cliEntry = script(
      "slow.mjs",
      `import * as fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetInterval(() => {}, 1000);\n`,
    );
    const abandoned = new AbortController();
    const outcome = analyzeInChildProcess({ cliEntry, signal: abandoned.signal }).then(
      () => undefined,
      (error: unknown) => error,
    );
    await vi.waitFor(() => expect(fs.existsSync(pidFile)).toBe(true), { timeout: 5000 });
    const pid = Number(fs.readFileSync(pidFile, "utf8"));

    abandoned.abort();

    expect(await outcome).toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(isRunning(pid)).toBe(false), { timeout: 5000 });
  });

  test("settles an aborted analysis only after the child has exited", async () => {
    const pidFile = path.join(tempDir, "pid");
    const exitedFile = path.join(tempDir, "exited");
    const cliEntry = script(
      "lingering.mjs",
      [
        `import * as fs from "node:fs";`,
        `process.on("SIGTERM", () => setTimeout(() => { fs.writeFileSync(${JSON.stringify(exitedFile)}, ""); process.exit(0); }, 300));`,
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
        `setInterval(() => {}, 1000);`,
      ].join("\n"),
    );
    const abandoned = new AbortController();
    const outcome = analyzeInChildProcess({ cliEntry, signal: abandoned.signal }).then(
      () => undefined,
      (error: unknown) => error,
    );
    await vi.waitFor(() => expect(fs.existsSync(pidFile)).toBe(true), { timeout: 5000 });
    const pid = Number(fs.readFileSync(pidFile, "utf8"));

    abandoned.abort();

    expect(await outcome).toMatchObject({ name: "AbortError" });
    expect(fs.existsSync(exitedFile)).toBe(true);
    expect(isRunning(pid)).toBe(false);
  });
});
