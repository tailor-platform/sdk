import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import { logger, runCommand } from "@tailor-platform/sdk/cli";
import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import open from "open";
import * as path from "pathe";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { prepareErdBuildsFromContext } from "./export";
import { loadLocalErdSchema } from "./local-schema";
import { erdServeCommand, resolveWatchPaths, runFreshErdExport, syncWatchPaths } from "./serve";
import type { ErdBuildResult } from "./export";
import type { LocalErdSchemaContext } from "./local-schema";

vi.mock("open", () => ({ default: vi.fn() }));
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

  test("does nothing when the paths are the same", () => {
    const watcher = { add: vi.fn(), unwatch: vi.fn() };

    syncWatchPaths(watcher, ["/a.ts"], ["/a.ts"]);

    expect(watcher.add).not.toHaveBeenCalled();
    expect(watcher.unwatch).not.toHaveBeenCalled();
  });
});

describe("erdServeCommand", () => {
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

  function isRunning(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  test("stops the export child when the signal aborts, so an abandoned load does not keep a full export running", async () => {
    const cliEntry = path.join(tempDir, "slow-export.mjs");
    const pidFile = path.join(tempDir, "pid");
    fs.writeFileSync(
      cliEntry,
      `import * as fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetInterval(() => {}, 1000);\n`,
    );
    const abandoned = new AbortController();
    const exporting = runFreshErdExport({
      cliEntry,
      outputDir: path.join(tempDir, "out"),
      signal: abandoned.signal,
    });
    const outcome = exporting.then(
      () => undefined,
      (error: unknown) => error,
    );
    await vi.waitFor(() => expect(fs.existsSync(pidFile)).toBe(true), { timeout: 5000 });
    const pid = Number(fs.readFileSync(pidFile, "utf8"));

    abandoned.abort();

    expect(await outcome).toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(isRunning(pid)).toBe(false), { timeout: 5000 });
  }, 12_000);
});
