import { followHostThemeScript } from "@tailor-platform/shared/studio-theme";
import { viewerScriptElements } from "@tailor-platform/shared/viewer-scripts";
import { describe, expect, test } from "vitest";
import { extractEmbeddedGraph, extractViewerOptions, renderViewerHtml } from "./viewer";
import type { AppGraph } from "@tailor-platform/sdk/cli";

const assets = {
  html: '<html><head><title>Architecture</title><link rel="stylesheet" href="./styles.css" /></head><body><script src="./viewer.js" type="module"></script></body></html>',
  css: "body { margin: 0; }",
  js: 'console.log("viewer");',
};

describe("renderViewerHtml", () => {
  test("the viewer HTML is self-contained and round-trips the graph", () => {
    const graph: AppGraph = {
      version: 1,
      app: { name: "app" },
      nodes: [{ id: "application:app", kind: "application", name: "app" }],
      edges: [],
    };
    const html = renderViewerHtml(graph, assets);
    expect(extractEmbeddedGraph(html)).toEqual(graph);
    expect(html).not.toMatch(/<script[^>]+src=|<link[^>]+href=/);
    expect(html).toContain(assets.css);
    expect(html).toContain(assets.js);
  });

  test("inlines the Studio theme before the viewer stylesheet", () => {
    const html = renderViewerHtml(undefined, assets);
    expect(html.indexOf("--studio-sunk")).toBeGreaterThan(-1);
    expect(html.indexOf("--studio-sunk")).toBeLessThan(html.indexOf(assets.css));
  });

  test("runs its scripts where a page inserts the viewer without running them", () => {
    const html = renderViewerHtml(undefined, assets);
    const { head, body } = viewerScriptElements({
      classic: followHostThemeScript,
      module: assets.js,
    });
    expect(html.indexOf(head)).toBeGreaterThan(html.indexOf("</style>"));
    expect(html.indexOf(head)).toBeLessThan(html.indexOf("<body"));
    expect(html.indexOf(body)).toBeGreaterThan(html.indexOf("<body"));
    expect(html.indexOf(body)).toBeLessThan(html.indexOf("</body>"));
  });

  test("a graph containing </script> does not break out of its element", () => {
    const graph = { version: 1, app: { name: "</script><b>" }, nodes: [], edges: [] } as AppGraph;
    expect(extractEmbeddedGraph(renderViewerHtml(graph, assets))?.app.name).toBe("</script><b>");
  });

  test("without a graph the shell asks for graph.json", () => {
    expect(extractEmbeddedGraph(renderViewerHtml(undefined, assets))).toBeUndefined();
  });

  test("host settings are embedded with the same escaping as the graph", () => {
    const html = renderViewerHtml(undefined, assets, { erdHref: "/x</script><b>" });
    expect(extractViewerOptions(html)).toEqual({ erdHref: "/x</script><b>" });
    expect(html.match(/<\/script>/g)).toHaveLength(3);
  });

  test("without host settings no settings block is embedded", () => {
    expect(extractViewerOptions(renderViewerHtml(undefined, assets))).toBeUndefined();
  });

  test("throws when the template lacks the asset references", () => {
    expect(() => renderViewerHtml(undefined, { ...assets, html: "<html></html>" })).toThrow(
      /asset references/,
    );
  });
});
