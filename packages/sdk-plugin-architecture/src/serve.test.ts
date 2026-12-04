import { describe, expect, test } from "vitest";
import { createLatestAnalysis, watchIgnored } from "./serve";
import type { AppGraph } from "@tailor-platform/sdk/cli";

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
