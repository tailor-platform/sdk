import * as fs from "node:fs";
import {
  isProcessRunning,
  killProcessInPidFile,
  leaveProcessHoldingOutput,
  waitForPidFile,
} from "@tailor-platform/shared/test-helpers/child-process";
import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { analyzeInChildProcess } from "./fresh-analysis";

describe("analyzeInChildProcess", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = tempDirForTest("architecture-analysis-");
  });

  function script(name: string, source: string): string {
    const file = path.join(tempDir, name);
    fs.writeFileSync(file, source);
    return file;
  }

  const outputPrelude = [
    `import * as fs from "node:fs";`,
    `const flag = process.argv.indexOf("-o");`,
    `if (flag === -1) process.exit(2);`,
    `const output = process.argv[flag + 1];`,
  ];

  test("returns the graph the child writes to its output file, ignoring what it prints", async () => {
    const graph = { version: 1, app: { name: "app" }, nodes: [], edges: [] };
    const cliEntry = script(
      "export.mjs",
      [
        ...outputPrelude,
        `console.log("hello from a user module");`,
        `process.stderr.write("Bundling\\n");`,
        `fs.writeFileSync(output, ${JSON.stringify(JSON.stringify(graph))});`,
      ].join("\n"),
    );

    expect(await analyzeInChildProcess({ cliEntry })).toEqual(graph);
  });

  test("passes the export command, an output file and the config path to the child", async () => {
    const cliEntry = script(
      "export.mjs",
      [...outputPrelude, `fs.writeFileSync(output, JSON.stringify(process.argv.slice(2)));`].join(
        "\n",
      ),
    );

    const args = (await analyzeInChildProcess({
      cliEntry,
      configPath: "app/tailor.config.ts",
    })) as unknown as string[];

    expect(args.slice(0, 3)).toEqual(["export", "--json", "-o"]);
    expect(path.isAbsolute(args[3] ?? "")).toBe(true);
    expect(args.slice(4)).toEqual(["--config", "app/tailor.config.ts"]);
  });

  test("removes the output file once the analysis has settled", async () => {
    const recorded = path.join(tempDir, "output-path");
    const cliEntry = script(
      "export.mjs",
      [
        ...outputPrelude,
        `fs.writeFileSync(${JSON.stringify(recorded)}, output);`,
        `fs.writeFileSync(output, "{}");`,
      ].join("\n"),
    );

    await analyzeInChildProcess({ cliEntry });

    expect(fs.existsSync(fs.readFileSync(recorded, "utf8"))).toBe(false);
  });

  test("shows the start of the output it cannot parse", async () => {
    const cliEntry = script(
      "export.mjs",
      [...outputPrelude, `fs.writeFileSync(output, "hello from a user module\\n{");`].join("\n"),
    );

    await expect(analyzeInChildProcess({ cliEntry })).rejects.toThrow(
      /Failed to parse the architecture export JSON output[\s\S]*hello from a user module/,
    );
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

  const timedOut = {
    message:
      "Analysis did not finish within 3 seconds. Check that the config file and every file it imports or lists finish loading.",
  };

  test.each([
    {
      when: "the signal aborts",
      timeoutMs: 60_000,
      abort: true,
      work: "setInterval(() => {}, 1000);",
      error: { name: "AbortError" },
    },
    {
      when: "the analysis does not finish in time",
      timeoutMs: 3000,
      abort: false,
      work: "setInterval(() => {}, 1000);",
      error: timedOut,
    },
    {
      when: "the analysis does not finish in time and a synchronous loop keeps its SIGTERM listener from running",
      timeoutMs: 3000,
      abort: false,
      work: `process.on("SIGTERM", () => {});\nfor (;;) {}`,
      error: timedOut,
    },
  ])(
    "stops the child when $when, and settles while a process the child left holds its stderr",
    async ({ timeoutMs, abort, work, error }) => {
      const pidFile = path.join(tempDir, "pid");
      const holderPidFile = path.join(tempDir, "holder-pid");
      onTestFinished(() => killProcessInPidFile(holderPidFile));
      const cliEntry = script(
        "slow.mjs",
        `${leaveProcessHoldingOutput(holderPidFile)}import * as fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\n${work}\n`,
      );
      const abandoned = new AbortController();
      const outcome = analyzeInChildProcess({
        cliEntry,
        signal: abort ? abandoned.signal : undefined,
        timeoutMs,
      }).then(
        () => undefined,
        (reason: unknown) => reason,
      );
      const pid = await waitForPidFile(pidFile);
      expect(isProcessRunning(pid)).toBe(true);

      if (abort) abandoned.abort();

      expect(await outcome).toMatchObject(error);
      expect(isProcessRunning(await waitForPidFile(holderPidFile))).toBe(true);
      await vi.waitFor(() => expect(isProcessRunning(pid)).toBe(false), { timeout: 5000 });
    },
    12_000,
  );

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
    const pid = await waitForPidFile(pidFile);

    abandoned.abort();

    expect(await outcome).toMatchObject({ name: "AbortError" });
    expect(fs.existsSync(exitedFile)).toBe(true);
    expect(isProcessRunning(pid)).toBe(false);
  }, 8_000);
});
