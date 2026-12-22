import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { loadConfig, logger, runCommand } from "@tailor-platform/sdk/cli";
import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import open from "open";
import { describe, expect, test, vi } from "vitest";
import { watch } from "zygiella";
import {
  architectureServeCommand,
  createArchitectureServer,
  createLatestAnalysis,
  keepWatching,
  outsideSourceFiles,
  watchIgnored,
  watchNewFiles,
  watchProject,
} from "./serve";
import type { AppGraph } from "@tailor-platform/sdk/cli";

vi.mock("open", () => ({ default: vi.fn() }));
vi.mock("zygiella", async (importOriginal) => {
  const actual = await importOriginal<typeof import("zygiella")>();
  return { ...actual, watch: vi.fn(actual.watch) };
});
vi.mock("@tailor-platform/sdk/cli", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tailor-platform/sdk/cli")>()),
  loadConfig: vi.fn(),
}));

function graphNamed(name: string): AppGraph {
  return { version: 1, app: { name }, nodes: [], edges: [] };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("createLatestAnalysis", () => {
  test("runs an analysis on the first request and reuses it until refreshed", async () => {
    let runs = 0;
    const analysis = createLatestAnalysis(async () => graphNamed(`run ${(runs += 1)}`));

    expect((await analysis.latest()).app.name).toBe("run 1");
    expect((await analysis.latest()).app.name).toBe("run 1");
    analysis.refresh();
    expect((await analysis.latest()).app.name).toBe("run 2");
  });

  test("a request made during an older analysis gets the newest one", async () => {
    const runs = [deferred<AppGraph>(), deferred<AppGraph>()];
    let index = 0;
    const analysis = createLatestAnalysis(() => runs[index++]!.promise);
    analysis.refresh();
    const waiting = analysis.latest();

    analysis.refresh();
    runs[0]!.resolve(graphNamed("stale"));
    runs[1]!.resolve(graphNamed("fresh"));

    expect((await waiting).app.name).toBe("fresh");
  });

  test("rejects with the failure, and reports only the newest result", async () => {
    const reported: string[] = [];
    const runs = [deferred<AppGraph>(), deferred<AppGraph>()];
    let index = 0;
    const analysis = createLatestAnalysis(
      () => runs[index++]!.promise,
      (result) => reported.push("graph" in result ? result.graph.app.name : result.error.message),
    );
    analysis.refresh();
    analysis.refresh();
    runs[0]!.resolve(graphNamed("stale"));
    runs[1]!.reject(new Error("Build failed: resolvers/a.ts"));

    await expect(analysis.latest()).rejects.toThrow("Build failed: resolvers/a.ts");
    expect(reported).toEqual(["Build failed: resolvers/a.ts"]);
  });

  test("refreshes during a run collapse into one rerun started after it settles", async () => {
    const reported: string[] = [];
    const runs = [deferred<AppGraph>(), deferred<AppGraph>()];
    let calls = 0;
    const analysis = createLatestAnalysis(
      () => runs[calls++]!.promise,
      (result) => reported.push("graph" in result ? result.graph.app.name : result.error.message),
    );
    analysis.refresh();
    const waiting = analysis.latest();
    analysis.refresh();
    analysis.refresh();
    analysis.refresh();
    expect(calls).toBe(1);

    runs[0]!.resolve(graphNamed("superseded"));
    await expect.poll(() => calls).toBe(2);
    runs[1]!.resolve(graphNamed("rerun"));

    expect((await waiting).app.name).toBe("rerun");
    expect(calls).toBe(2);
    expect(reported).toEqual(["rerun"]);
  });

  test("a throwing result listener affects neither latest() nor raises an unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const run = deferred<AppGraph>();
      const analysis = createLatestAnalysis(
        () => run.promise,
        () => {
          throw new Error("listener failed");
        },
      );
      analysis.refresh();
      run.resolve(graphNamed("fresh"));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
      expect((await analysis.latest()).app.name).toBe("fresh");
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("a failed run with a pending rerun resolves with the rerun", async () => {
    const reported: string[] = [];
    const runs = [deferred<AppGraph>(), deferred<AppGraph>()];
    let calls = 0;
    const analysis = createLatestAnalysis(
      () => runs[calls++]!.promise,
      (result) => reported.push("graph" in result ? result.graph.app.name : result.error.message),
    );
    analysis.refresh();
    analysis.refresh();
    const waiting = analysis.latest();
    expect(calls).toBe(1);

    runs[0]!.reject(new Error("Build failed: resolvers/a.ts"));
    await expect.poll(() => calls).toBe(2);
    runs[1]!.resolve(graphNamed("rerun"));

    expect((await waiting).app.name).toBe("rerun");
    expect(reported).toEqual(["rerun"]);
  });

  test("shutdown aborts the running analysis, drops the pending rerun and settles waiters", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const reported: string[] = [];
      const signals: (AbortSignal | undefined)[] = [];
      const run = deferred<AppGraph>();
      const shutdown = new AbortController();
      const analysis = createLatestAnalysis(
        (signal) => {
          signals.push(signal);
          signal?.addEventListener("abort", () => run.reject(signal.reason), { once: true });
          return run.promise;
        },
        (result) => reported.push("graph" in result ? result.graph.app.name : result.error.message),
        shutdown.signal,
      );
      analysis.refresh();
      const waiting = analysis.latest();
      analysis.refresh();

      shutdown.abort();

      await expect(waiting).rejects.toThrow("shutting down");
      expect(signals).toHaveLength(1);
      expect(signals[0]?.aborted).toBe(true);
      analysis.refresh();
      await expect(analysis.latest()).rejects.toThrow("shutting down");
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(signals).toHaveLength(1);
      expect(reported).toEqual([]);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("a waiting request settles at shutdown even if the analysis ignores the signal", async () => {
    const run = deferred<AppGraph>();
    let calls = 0;
    const shutdown = new AbortController();
    const analysis = createLatestAnalysis(
      () => {
        calls += 1;
        return run.promise;
      },
      () => {},
      shutdown.signal,
    );
    const waiting = analysis.latest();
    analysis.refresh();

    shutdown.abort();
    await expect(waiting).rejects.toThrow("shutting down");
    run.resolve(graphNamed("late"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(calls).toBe(1);
  });

  test("refresh after shutdown does not start an analysis", async () => {
    let calls = 0;
    const shutdown = new AbortController();
    shutdown.abort();
    const analysis = createLatestAnalysis(
      async () => {
        calls += 1;
        return graphNamed("never");
      },
      () => {},
      shutdown.signal,
    );
    analysis.refresh();
    await expect(analysis.latest()).rejects.toThrow("shutting down");
    expect(calls).toBe(0);
  });
});

describe("watchIgnored", () => {
  const ignored = watchIgnored("/app", "/app/build-out");

  test("skips dependencies, VCS data and build output", () => {
    expect(ignored("/app/node_modules/x/index.js")).toBe(true);
    expect(ignored("/app/.git/HEAD")).toBe(true);
    expect(ignored("/app/.tailor/cache/a.js")).toBe(true);
    expect(ignored("/app/build-out/a.js")).toBe(true);
  });

  test("watches project sources", () => {
    expect(ignored("/app")).toBe(false);
    expect(ignored("/app/tailor.config.ts")).toBe(false);
    expect(ignored("/app/resolvers/a.ts")).toBe(false);
  });
});

describe("createArchitectureServer", () => {
  const get = async (port: number, headers: Record<string, string>) =>
    await new Promise<{ status: number; body: string }>((resolve, reject) => {
      http
        .get({ host: "127.0.0.1", port, path: "/graph.json", headers }, (res) => {
          let body = "";
          res.on("data", (chunk) => (body += chunk));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
        })
        .on("error", reject);
    });

  const withServer = async (run: (port: number) => Promise<void>) => {
    const server = createArchitectureServer(async () => new Response("graph"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      await run((server.address() as { port: number }).port);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };

  test("serves a request addressed to the local host", async () => {
    await withServer(async (port) => {
      expect(await get(port, { host: `127.0.0.1:${port}` })).toEqual({
        status: 200,
        body: "graph",
      });
      expect((await get(port, { host: `localhost:${port}` })).status).toBe(200);
    });
  });

  test("rejects a request whose Host header names another host", async () => {
    await withServer(async (port) => {
      const res = await get(port, { host: "evil.example" });
      expect(res.status).toBe(403);
      expect(res.body).not.toContain("graph");
    });
  });

  test("rejects a request made from another site", async () => {
    await withServer(async (port) => {
      const res = await get(port, { host: `127.0.0.1:${port}`, "sec-fetch-site": "cross-site" });
      expect(res.status).toBe(403);
    });
  });
});

describe("outsideSourceFiles", () => {
  const graph = (overrides: Partial<AppGraph>): AppGraph => ({
    version: 1,
    app: { name: "app" },
    nodes: [],
    edges: [],
    ...overrides,
  });

  test("lists source files outside the project directory, once each", () => {
    const files = outsideSourceFiles(
      graph({
        nodes: [
          {
            id: "function:a",
            kind: "resolver",
            name: "a",
            source: { file: "resolvers/a.ts" },
            unresolved: [{ file: "../shared/q.ts", line: 3 }],
          },
        ],
        edges: [
          {
            from: "resolver:api/a",
            to: "tailordbType:main/Item",
            relation: "read",
            origin: "code",
            source: { file: "../shared/q.ts", line: 1 },
          },
          {
            from: "resolver:api/a",
            to: "tailordbType:main/Other",
            relation: "read",
            origin: "code",
            source: { file: "../../lib/x.ts", line: 9 },
          },
        ],
      }),
      "/work/app",
    );
    expect(files.toSorted()).toEqual(["/lib/x.ts", "/work/shared/q.ts"]);
  });

  test("resolves against the real directory when the config directory is a symlink", () => {
    const root = tempDirForTest("outside-sources-");
    fs.mkdirSync(path.join(root, "real/app"), { recursive: true });
    fs.mkdirSync(path.join(root, "real/shared"), { recursive: true });
    fs.symlinkSync(path.join(root, "real/app"), path.join(root, "alias"));
    const files = outsideSourceFiles(
      graph({
        edges: [
          {
            from: "a",
            to: "b",
            relation: "read",
            origin: "code",
            source: { file: "../shared/q.ts" },
          },
        ],
      }),
      path.join(root, "alias"),
    );
    expect(files).toEqual([path.join(root, "real/shared/q.ts")]);
  });

  test("returns nothing when every source is inside the project", () => {
    expect(
      outsideSourceFiles(
        graph({
          edges: [
            {
              from: "a",
              to: "b",
              relation: "read",
              origin: "code",
              source: { file: "resolvers/a.ts" },
            },
          ],
        }),
        "/work/app",
      ),
    ).toEqual([]);
  });
});

describe("watchProject", () => {
  test("rescans the project when CHOKIDAR_USEPOLLING asks for polling", async () => {
    vi.stubEnv("CHOKIDAR_USEPOLLING", "true");
    const watcher = watchProject(tempDirForTest("architecture-polling-"), () => {});
    vi.unstubAllEnvs();
    await watcher.close();

    expect(watch).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ rescanInterval: 100 }),
    );
  });
});

describe("keepWatching", () => {
  test("keeps reporting a watched outside file after it is deleted and recreated", async () => {
    const root = tempDirForTest("outside-watch-");
    const projectDir = path.join(root, "app");
    const file = path.join(root, "shared", "q.ts");
    fs.mkdirSync(projectDir);
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, "export const a = 1;");
    let changes = 0;
    // macOS reports directory changes through FSEvents, which lags by seconds under load.
    vi.stubEnv("CHOKIDAR_USEPOLLING", "true");
    const watcher = watchProject(projectDir, () => {
      changes += 1;
    });
    vi.unstubAllEnvs();
    try {
      await new Promise<void>((resolve) => watcher.once("ready", () => resolve()));
      watcher.add(file);
      keepWatching(watcher, new Set([file]));
      await new Promise((resolve) => setTimeout(resolve, 300));

      fs.rmSync(file);
      await vi.waitFor(() => expect(changes).toBe(1), { timeout: 5000 });

      fs.writeFileSync(file, "export const a = 2;");
      await vi.waitFor(() => expect(changes).toBeGreaterThan(1), { timeout: 5000 });
    } finally {
      await watcher.close();
    }
  }, 15_000);
});

describe("watchNewFiles", () => {
  test("adds only the files that are not watched yet and remembers them", () => {
    const watcher = { add: vi.fn() };
    const known = new Set(["/shared/a.ts"]);

    watchNewFiles(watcher, known, ["/shared/a.ts", "/shared/b.ts"]);

    expect(watcher.add).toHaveBeenCalledExactlyOnceWith(["/shared/b.ts"]);
    expect([...known]).toEqual(["/shared/a.ts", "/shared/b.ts"]);
  });

  test("does not call add when every file is already watched", () => {
    const watcher = { add: vi.fn() };

    watchNewFiles(watcher, new Set(["/shared/a.ts"]), ["/shared/a.ts"]);

    expect(watcher.add).not.toHaveBeenCalled();
  });
});

describe("architectureServeCommand", () => {
  test("warns when the browser launcher exits with an error", async () => {
    const projectDir = tempDirForTest("architecture-serve-");
    const stop = new AbortController();
    vi.mocked(loadConfig).mockImplementation(async () => {
      stop.abort();
      return { config: { path: path.join(projectDir, "tailor.config.ts") } } as never;
    });
    vi.mocked(open).mockResolvedValue(Object.assign(new EventEmitter(), { exitCode: 1 }) as never);
    using warn = vi.spyOn(logger, "warn").mockImplementation(() => {});

    await runCommand(
      {
        ...architectureServeCommand,
        run: (args: never) =>
          architectureServeCommand.run?.(Object.assign({}, args, { $signal: stop.signal })),
      } as typeof architectureServeCommand,
      ["--open"],
    );

    expect(warn).toHaveBeenCalledWith(
      "Failed to open browser automatically. Please open the URL above manually.",
    );
  });
});
