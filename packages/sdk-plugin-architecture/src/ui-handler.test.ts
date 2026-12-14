import { describe, expect, test, vi } from "vitest";
import { createArchitectureUiHandler, createArchitectureUiHandlers } from "./ui-handler";
import { extractViewerOptions } from "./viewer";
import type { AppGraph } from "@tailor-platform/sdk/cli";

const graph: AppGraph = { version: 1, app: { name: "app" }, nodes: [], edges: [] };
const assets = {
  html: '<html><head><link rel="stylesheet" href="./styles.css" /></head><body><script src="./viewer.js" type="module"></script></body></html>',
  css: "",
  js: "",
};
const handler = createArchitectureUiHandler({ analyze: async () => graph, assets });
const ctx = {
  basePath: "/plugins/architecture/",
  getSelection: () => ({}),
  onSelectionChange: () => () => {},
};

describe("createArchitectureUiHandler", () => {
  test("GET / returns the shell without running the analysis", async () => {
    let ran = false;
    const h = createArchitectureUiHandler({
      analyze: async () => {
        ran = true;
        return graph;
      },
      assets,
    });
    const res = await h(new Request("http://x/"), ctx);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/text\/html/);
    expect(res.headers.get("cache-control")).toBe("no-cache");
    expect(ran).toBe(false);
  });

  test("the overview links its cards to the Data flow tab of the same Studio", async () => {
    const html = await (await handler(new Request("http://x/"), ctx)).text();
    expect(extractViewerOptions(html)).toEqual({ dataFlowHref: "/data-flow" });
  });

  test("the Data flow tab shows the data flow and links tables to the ERD tab", async () => {
    const { dataFlow } = createArchitectureUiHandlers({ analyze: async () => graph, assets });
    const html = await (
      await dataFlow(new Request("http://x/"), { ...ctx, basePath: "/plugins/data-flow/" })
    ).text();
    expect(extractViewerOptions(html)).toEqual({ view: "dataFlow", erdHref: "/tailordb-erd" });
  });

  test("outside Studio the overview has no links", async () => {
    const html = await (await handler(new Request("http://x/"), { basePath: "/" })).text();
    expect(extractViewerOptions(html)).toBeUndefined();
  });

  test("both views answer graph.json from one analysis", async () => {
    let calls = 0;
    const views = createArchitectureUiHandlers({
      analyze: async () => {
        calls += 1;
        return graph;
      },
      assets,
      analyzeOnStart: true,
    });
    for (const h of [views.architecture, views.dataFlow]) {
      expect(await (await h(new Request("http://x/graph.json"), ctx)).json()).toEqual(graph);
    }
    expect(calls).toBe(1);
  });

  test("GET /graph.json returns the graph", async () => {
    const res = await handler(new Request("http://x/graph.json"), ctx);
    expect(res.headers.get("cache-control")).toBe("no-cache");
    expect(await res.json()).toEqual(graph);
  });

  test("hands the request's abort signal to the analysis", async () => {
    const received: (AbortSignal | undefined)[] = [];
    const h = createArchitectureUiHandler({
      analyze: async (signal) => {
        received.push(signal);
        return graph;
      },
    });
    const abandoned = new AbortController();
    await h(new Request("http://x/graph.json", { signal: abandoned.signal }), ctx);
    abandoned.abort();
    expect(received[0]?.aborted).toBe(true);
  });

  describe("concurrent analyses", () => {
    function deferred<T>() {
      let resolve!: (value: T) => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    }

    function queuedAnalyses() {
      const runs: {
        signal: AbortSignal | undefined;
        result: ReturnType<typeof deferred<AppGraph>>;
      }[] = [];
      const h = createArchitectureUiHandler({
        analyze: (signal) => {
          const result = deferred<AppGraph>();
          runs.push({ signal, result });
          return result.promise;
        },
      });
      const request = (controller = new AbortController()) =>
        h(new Request("http://x/graph.json", { signal: controller.signal }), ctx);
      return { runs, request };
    }

    const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

    test("a second request starts its analysis only after the first settles", async () => {
      const { runs, request } = queuedAnalyses();
      const first = request();
      const second = request();
      await settle();
      expect(runs).toHaveLength(1);

      runs[0]!.result.resolve(graph);
      expect(await (await first).json()).toEqual(graph);
      await settle();
      expect(runs).toHaveLength(2);
      runs[1]!.result.resolve(graph);
      expect((await second).status).toBe(200);
    });

    test("aborting a queued request never starts its analysis", async () => {
      const { runs, request } = queuedAnalyses();
      const first = request();
      const abandoned = new AbortController();
      const second = request(abandoned);
      const third = request();
      await settle();

      abandoned.abort();
      const aborted = await second;
      expect(aborted.status).toBe(500);
      expect(await aborted.json()).toEqual({ error: "This operation was aborted" });
      expect(runs).toHaveLength(1);

      runs[0]!.result.resolve(graph);
      await first;
      await settle();
      expect(runs).toHaveLength(2);
      expect(runs[1]!.signal?.aborted).toBe(false);
      runs[1]!.result.resolve(graph);
      expect((await third).status).toBe(200);
    });

    test("aborting the running request starts the queued one only after the first settles", async () => {
      const { runs, request } = queuedAnalyses();
      const abandoned = new AbortController();
      const first = request(abandoned);
      const second = request();
      await settle();

      abandoned.abort();
      await settle();
      expect(runs[0]!.signal?.aborted).toBe(true);
      expect(runs).toHaveLength(1);

      runs[0]!.result.reject(new Error("aborted"));
      expect((await first).status).toBe(500);
      await settle();
      expect(runs).toHaveLength(2);
      runs[1]!.result.resolve(graph);
      expect((await second).status).toBe(200);
    });
  });

  test("analysis failure becomes a 500 with the message", async () => {
    const h = createArchitectureUiHandler({
      analyze: async () => {
        throw new Error("Build failed: src/resolver/a.ts");
      },
    });
    const res = await h(new Request("http://x/graph.json"), ctx);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Build failed: src/resolver/a.ts" });
  });

  describe("analyzeOnStart", () => {
    const other: AppGraph = { ...graph, app: { name: "other" } };

    function countingAnalyze(results: (AppGraph | Error)[]) {
      const state = { calls: 0 };
      const analyze = async () => {
        const result = results[Math.min(state.calls, results.length - 1)]!;
        state.calls += 1;
        if (result instanceof Error) throw result;
        return result;
      };
      return { state, analyze };
    }

    const get = (h: ReturnType<typeof createArchitectureUiHandler>, query = "") =>
      h(new Request(`http://x/graph.json${query}`), ctx);

    test("starts the analysis when the handler is created", async () => {
      const { state, analyze } = countingAnalyze([graph]);
      createArchitectureUiHandler({ analyze, assets, analyzeOnStart: true });
      await vi.waitFor(() => expect(state.calls).toBe(1));
    });

    test("answers every plain request with the analysis made at start", async () => {
      const { state, analyze } = countingAnalyze([graph, other]);
      const h = createArchitectureUiHandler({ analyze, assets, analyzeOnStart: true });
      expect(await (await get(h)).json()).toEqual(graph);
      expect(await (await get(h)).json()).toEqual(graph);
      expect(state.calls).toBe(1);
    });

    test("analyzes again for ?fresh=1 and answers later plain requests with that result", async () => {
      const { state, analyze } = countingAnalyze([graph, other]);
      const h = createArchitectureUiHandler({ analyze, assets, analyzeOnStart: true });
      expect(await (await get(h, "?fresh=1")).json()).toEqual(other);
      expect(await (await get(h)).json()).toEqual(other);
      expect(state.calls).toBe(2);
    });

    test("drops a failed start analysis and analyzes again on the next request", async () => {
      const { state, analyze } = countingAnalyze([new Error("config broken"), graph]);
      const h = createArchitectureUiHandler({ analyze, assets, analyzeOnStart: true });
      const res = await get(h);
      expect([res.status, await res.json()]).toEqual([200, graph]);
      expect(state.calls).toBe(2);
    });

    test("an aborted request stops waiting for the start analysis, which still serves the others", async () => {
      let finishStart: (value: AppGraph) => void = () => {};
      let calls = 0;
      const analyze = () => {
        calls += 1;
        return new Promise<AppGraph>((resolve) => {
          finishStart = resolve;
        });
      };
      const h = createArchitectureUiHandler({ analyze, assets, analyzeOnStart: true });
      await vi.waitFor(() => expect(calls).toBe(1));
      const controller = new AbortController();
      const waiting = h(new Request("http://x/graph.json", { signal: controller.signal }), ctx);
      controller.abort();
      const settled = await Promise.race([
        waiting.then(() => "settled"),
        new Promise((resolve) => setTimeout(() => resolve("still waiting"), 50)),
      ]);
      expect(settled).toBe("settled");
      finishStart(graph);
      expect(await (await get(h)).json()).toEqual(graph);
      expect(calls).toBe(1);
    });

    test("requests waiting on a failed start analysis share one retry", async () => {
      let failStart: (error: Error) => void = () => {};
      let calls = 0;
      const analyze = () => {
        calls += 1;
        if (calls > 1) return Promise.resolve(graph);
        return new Promise<AppGraph>((_, reject) => {
          failStart = reject;
        });
      };
      const h = createArchitectureUiHandler({ analyze, assets, analyzeOnStart: true });
      await vi.waitFor(() => expect(calls).toBe(1));
      const responses = [get(h), get(h)];
      failStart(new Error("config broken"));
      const settled = await Promise.all(responses);
      expect(settled.map((res) => res.status)).toEqual([200, 200]);
      expect(calls).toBe(2);
    });

    test("keeps a failure of the analysis a request asked for as a 500", async () => {
      const { analyze } = countingAnalyze([graph, new Error("config broken")]);
      const h = createArchitectureUiHandler({ analyze, assets, analyzeOnStart: true });
      const res = await get(h, "?fresh=1");
      expect([res.status, await res.json()]).toEqual([500, { error: "config broken" }]);
    });

    test("without the option every request analyzes", async () => {
      const { state, analyze } = countingAnalyze([graph]);
      const h = createArchitectureUiHandler({ analyze, assets });
      await get(h);
      await get(h);
      expect(state.calls).toBe(2);
    });
  });

  test("HEAD answers 200 without a body or an analysis", async () => {
    let ran = false;
    const h = createArchitectureUiHandler({
      analyze: async () => {
        ran = true;
        return graph;
      },
    });
    const res = await h(new Request("http://x/graph.json", { method: "HEAD" }), ctx);
    expect([res.status, await res.text(), ran]).toEqual([200, "", false]);
  });

  test("other methods and paths are rejected", async () => {
    const post = await handler(new Request("http://x/", { method: "POST" }), ctx);
    expect([post.status, post.headers.get("allow")]).toEqual([405, "GET, HEAD"]);
    expect((await handler(new Request("http://x/nope"), ctx)).status).toBe(404);
  });
});
