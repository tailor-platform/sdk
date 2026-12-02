import { describe, expect, test } from "vitest";
import { createArchitectureUiHandler } from "./ui";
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

  test("the shell links types to the ERD tab of the same Studio", async () => {
    const html = await (await handler(new Request("http://x/"), ctx)).text();
    expect(extractViewerOptions(html)).toEqual({ erdHref: "/tailordb-erd" });
  });

  test("outside Studio the shell has no ERD link", async () => {
    const html = await (await handler(new Request("http://x/"), { basePath: "/" })).text();
    expect(extractViewerOptions(html)).toBeUndefined();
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
