import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import { logger, runCommand } from "@tailor-platform/sdk/cli";
import {
  isProcessRunning,
  killProcessInPidFile,
  leaveProcessHoldingOutput,
  waitForPidFile,
} from "@tailor-platform/shared/test-helpers/child-process";
import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import open from "open";
import * as path from "pathe";
import { beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { watch } from "zygiella";
import { prepareErdBuildsFromContext } from "./export";
import { loadLocalErdSchema } from "./local-schema";
import { erdServeCommand, resolveWatchPaths, runFreshErdExport, syncWatchPaths } from "./serve";
import type { ErdBuildResult } from "./export";
import type { LocalErdSchemaContext } from "./local-schema";

vi.mock("open", () => ({ default: vi.fn() }));
vi.mock("zygiella", async (importOriginal) => {
  const actual = await importOriginal<typeof import("zygiella")>();
  return { ...actual, watch: vi.fn(actual.watch) };
});
vi.mock("./local-schema", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./local-schema")>()),
  loadLocalErdSchema: vi.fn(),
}));
vi.mock("./export", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./export")>()),
  prepareErdBuildsFromContext: vi.fn(),
}));

describe("resolveWatchPaths", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = tempDirForTest("tailordb-erd-watch-");
  });

  test("expands TailorDB file globs and includes the literal base directory", async () => {
    const configPath = path.join(tempDir, "tailor.config.ts");
    const typeDir = path.join(tempDir, "tailordb");
    const typeFile = path.join(typeDir, "user.ts");
    fs.writeFileSync(configPath, "export default {};");
    fs.mkdirSync(typeDir);
    fs.writeFileSync(typeFile, "export const User = {};");

    const context = {
      config: {
        path: configPath,
        db: {
          main: {
            files: [path.join(typeDir, "*.ts")],
          },
        },
      },
      namespaces: [],
    } as unknown as LocalErdSchemaContext;
    const results = [{ namespace: "main" }] as ErdBuildResult[];

    const paths = await resolveWatchPaths(context, results);

    expect(paths).toContain(configPath);
    expect(paths).toContain(typeFile);
    expect(paths).toContain(typeDir);
    expect(paths).not.toContain(path.join(typeDir, "*.ts"));
  });
});

describe("syncWatchPaths", () => {
  test("adds the new paths and unwatches the removed ones, leaving the others alone", () => {
    const watcher = { add: vi.fn(), unwatch: vi.fn() };

    syncWatchPaths(watcher, ["/a.ts", "/b.ts"], ["/b.ts", "/c.ts"]);

    expect(watcher.unwatch).toHaveBeenCalledExactlyOnceWith(["/a.ts"]);
    expect(watcher.add).toHaveBeenCalledExactlyOnceWith(["/c.ts"]);
  });

  test("reports a file saved just before it is listed under a watched directory", async () => {
    const dir = fs.realpathSync(tempDirForTest("tailordb-erd-sync-"));
    const file = path.join(dir, "new.ts");
    const watcher = watch([dir], { ignoreInitial: true });
    const reported: string[] = [];
    watcher.on("add", (added) => reported.push(path.normalize(added)));
    try {
      await watcher.ready;

      fs.writeFileSync(file, "export const a = 1;");
      syncWatchPaths(watcher, [dir], [dir, file]);

      await vi.waitFor(() => expect(reported).toContain(file), { timeout: 5000 });
    } finally {
      await watcher.close();
    }
  });

  test("keeps watching a listed file after the directory that covered it is dropped", async () => {
    const dir = fs.realpathSync(tempDirForTest("tailordb-erd-sync-"));
    const file = path.join(dir, "new.ts");
    fs.writeFileSync(file, "export const a = 1;");
    const watcher = watch([dir], { ignoreInitial: true });
    const reported: string[] = [];
    watcher.on("change", (changed) => reported.push(path.normalize(changed)));
    try {
      await watcher.ready;
      syncWatchPaths(watcher, [dir], [dir, file]);
      syncWatchPaths(watcher, [dir, file], [file]);
      await watcher.ready;

      fs.writeFileSync(file, "export const a = 22;");

      await vi.waitFor(() => expect(reported).toContain(file), { timeout: 3000 });
    } finally {
      await watcher.close();
    }
  });

  test("does nothing when the paths are the same", () => {
    const watcher = { add: vi.fn(), unwatch: vi.fn() };

    syncWatchPaths(watcher, ["/a.ts"], ["/a.ts"]);

    expect(watcher.add).not.toHaveBeenCalled();
    expect(watcher.unwatch).not.toHaveBeenCalled();
  });
});

describe("erdServeCommand", () => {
  test("rescans the watched files when CHOKIDAR_USEPOLLING asks for polling", async () => {
    const tempDir = tempDirForTest("tailordb-erd-polling-");
    const configPath = path.join(tempDir, "tailor.config.ts");
    fs.writeFileSync(configPath, "export default {};");
    const stop = new AbortController();
    vi.mocked(loadLocalErdSchema).mockImplementation(async () => {
      stop.abort();
      return { config: { path: configPath }, sites: {}, namespaces: [] } as never;
    });
    vi.mocked(prepareErdBuildsFromContext).mockReturnValue([
      { namespace: "main", distDir: tempDir },
    ]);
    vi.stubEnv("CHOKIDAR_USEPOLLING", "true");
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });

    await runCommand(
      {
        ...erdServeCommand,
        run: (args: never) =>
          erdServeCommand.run?.(Object.assign({}, args, { $signal: stop.signal })),
      } as typeof erdServeCommand,
      [],
    );

    expect(watch).toHaveBeenLastCalledWith(
      [configPath],
      expect.objectContaining({ rescanInterval: 100 }),
    );
  });

  test("warns when the browser launcher exits with an error", async () => {
    const tempDir = tempDirForTest("tailordb-erd-serve-");
    const configPath = path.join(tempDir, "tailor.config.ts");
    fs.writeFileSync(configPath, "export default {};");
    const stop = new AbortController();
    vi.mocked(loadLocalErdSchema).mockImplementation(async () => {
      stop.abort();
      return { config: { path: configPath }, sites: {}, namespaces: [] } as never;
    });
    vi.mocked(prepareErdBuildsFromContext).mockReturnValue([
      { namespace: "main", distDir: tempDir },
    ]);
    vi.mocked(open).mockResolvedValue(Object.assign(new EventEmitter(), { exitCode: 1 }) as never);
    using warn = vi.spyOn(logger, "warn").mockImplementation(() => {});

    await runCommand(
      {
        ...erdServeCommand,
        run: (args: never) =>
          erdServeCommand.run?.(Object.assign({}, args, { $signal: stop.signal })),
      } as typeof erdServeCommand,
      ["--open"],
    );

    expect(warn).toHaveBeenCalledWith(
      "Failed to open browser automatically. Please open the URL above manually.",
    );
  });
});

describe("runFreshErdExport", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = tempDirForTest("tailordb-erd-export-");
  });

  test.each([
    {
      when: "the signal aborts, so an abandoned load does not keep a full export running",
      timeoutMs: 60_000,
      abort: true,
      error: { name: "AbortError" },
    },
    {
      when: "it does not finish in time, and fails",
      timeoutMs: 3000,
      abort: false,
      error: {
        message:
          "Fresh ERD export failed: did not finish within 3 seconds. Check that the config file and every file it imports or lists finish loading.",
      },
    },
  ])(
    "stops the export child and settles only after it has exited when $when",
    async ({ timeoutMs, abort, error }) => {
      const cliEntry = path.join(tempDir, "slow-export.mjs");
      const pidFile = path.join(tempDir, "pid");
      fs.writeFileSync(
        cliEntry,
        [
          `import * as fs from "node:fs";`,
          `process.on("SIGTERM", () => setTimeout(() => process.exit(0), 300));`,
          `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
          `setInterval(() => {}, 1000);`,
        ].join("\n"),
      );
      const abandoned = new AbortController();
      const exporting = runFreshErdExport({
        cliEntry,
        outputDir: path.join(tempDir, "out"),
        signal: abort ? abandoned.signal : undefined,
        timeoutMs,
      });
      const outcome = exporting.then(
        () => undefined,
        (reason: unknown) => reason,
      );
      const pid = await waitForPidFile(pidFile);
      expect(isProcessRunning(pid)).toBe(true);

      if (abort) abandoned.abort();

      expect(await outcome).toMatchObject(error);
      expect(isProcessRunning(pid)).toBe(false);
    },
    12_000,
  );

  test("returns the results of an export that exited while a process it left holds its output", async () => {
    const holderPidFile = path.join(tempDir, "holder-pid");
    onTestFinished(() => killProcessInPidFile(holderPidFile));
    const results = [{ namespace: "main", distDir: "/dist/main" }];
    const cliEntry = path.join(tempDir, "export.mjs");
    fs.writeFileSync(
      cliEntry,
      `${leaveProcessHoldingOutput(holderPidFile)}console.log(${JSON.stringify(JSON.stringify(results))});\n`,
    );

    expect(await runFreshErdExport({ cliEntry, outputDir: path.join(tempDir, "out") })).toEqual(
      results,
    );
    expect(isProcessRunning(await waitForPidFile(holderPidFile))).toBe(true);
  }, 12_000);
});
