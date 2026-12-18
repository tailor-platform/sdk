import * as vm from "node:vm";
import { describe, expect, test } from "vitest";
import { viewerScriptFallback, viewerScriptMarker, viewerScriptTag } from "./viewer-scripts";

interface FakeScript {
  tag: string;
  textContent: string;
}

function runFallback(options: { scripts: FakeScript[]; marked: boolean }) {
  const handler = /onerror="([^"]*)"/.exec(viewerScriptFallback)?.[1];
  if (handler === undefined) throw new Error("onerror handler not found");
  const appended: { type: string; textContent: string }[] = [];
  const document = {
    documentElement: { dataset: options.marked ? { tailorViewerBooted: "1" } : {} },
    querySelectorAll: (selector: string) => {
      const attribute = /^script\[([\w-]+)\]$/.exec(selector)?.[1];
      if (attribute === undefined) throw new Error(`Unexpected selector ${selector}`);
      return options.scripts
        .filter(({ tag }) => new RegExp(`\\s${attribute}[\\s=>]`).test(tag))
        .map(({ tag, textContent }) => ({
          type: /type="([^"]*)"/.exec(tag)?.[1] ?? "",
          textContent,
        }));
    },
    createElement: () => ({ type: "", textContent: "" }),
    body: { appendChild: (node: { type: string; textContent: string }) => appended.push(node) },
  };
  vm.runInNewContext(handler, { document });
  return appended;
}

describe("viewerScriptFallback", () => {
  const scripts: FakeScript[] = [
    { tag: viewerScriptTag(), textContent: "theme()" },
    { tag: '<script type="application/json" id="erd-schema">', textContent: "{}" },
    { tag: "<script>", textContent: "host()" },
    { tag: viewerScriptTag("module"), textContent: "app()" },
  ];

  test("re-creates the viewer's scripts in document order when none of them ran", () => {
    expect(runFallback({ scripts, marked: false })).toEqual([
      { type: "", textContent: "theme()" },
      { type: "module", textContent: "app()" },
    ]);
  });

  test("writes a classic script without a type, so the browser runs it", () => {
    expect(viewerScriptTag()).not.toMatch(/type=/);
  });

  test("does nothing once the viewer's scripts ran", () => {
    expect(runFallback({ scripts, marked: true })).toEqual([]);
  });

  test("marks the scripts as run from the first viewer script", () => {
    const dataset: Record<string, string> = {};
    vm.runInNewContext(viewerScriptMarker, { document: { documentElement: { dataset } } });
    expect(runFallback({ scripts, marked: dataset.tailorViewerBooted === "1" })).toEqual([]);
  });
});
