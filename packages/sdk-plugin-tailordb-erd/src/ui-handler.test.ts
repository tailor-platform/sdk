import * as fs from "node:fs";
import * as path from "pathe";
import { describe, expect, test, vi } from "vitest";
import { createErdUiHandler } from "./ui-handler";

const context = { basePath: "/plugins/tailordb-erd/" };
const root = "http://127.0.0.1:7777/";
const fresh = `${root}?fresh=1`;

type Page = (outputDir: string, run: number) => string | Error | Promise<string | Error>;

function exportViewer(page: Page) {
  const outputDirs: string[] = [];
  const signals: (AbortSignal | undefined)[] = [];
  return {
    outputDirs,
    signals,
    run: async (outputDir: string, signal?: AbortSignal) => {
      outputDirs.push(outputDir);
      signals.push(signal);
      const html = await page(outputDir, outputDirs.length);
      if (html instanceof Error) throw html;
      const distDir = path.join(outputDir, "main", "dist");
      fs.mkdirSync(distDir, { recursive: true });
      fs.writeFileSync(path.join(distDir, "index.html"), html);
      return [{ namespace: "main", distDir }];
    },
  };
}

function loadErrorOf(html: string): unknown {
  const block = /<script type="application\/json" id="erd-load-error">(.*?)<\/script>/.exec(html);
  return block ? JSON.parse(block[1]!) : undefined;
}

describe("createErdUiHandler", () => {
  test("exports once when created and answers every page load with that export", async () => {
    const exporter = exportViewer(() => "<html>viewer</html>");
    const handler = createErdUiHandler({ exportViewer: exporter.run });
    const exportsBeforeLoad = exporter.outputDirs.length;

    const responses = await Promise.all([
      handler(new Request(root), context),
      handler(new Request(root), context),
    ]);

    expect(exportsBeforeLoad).toBe(1);
    expect(exporter.outputDirs).toHaveLength(1);
    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    expect(responses[0]!.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(await Promise.all(responses.map((response) => response.text()))).toEqual([
      "<html>viewer</html>",
      "<html>viewer</html>",
    ]);
  });

  test("exports again for ?fresh=1 and answers later page loads with that export, even when the start export fails after it", async () => {
    let failStartExport = () => {};
    const exporter = exportViewer((_, run) =>
      run === 1
        ? new Promise<Error>((resolve) => {
            failStartExport = () => resolve(new Error("start export failed"));
          })
        : `<html>v${run}</html>`,
    );
    const handler = createErdUiHandler({ exportViewer: exporter.run });

    const reloaded = await handler(new Request(fresh), context);
    failStartExport();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const later = await handler(new Request(root), context);

    expect([await reloaded.text(), await later.text(), exporter.outputDirs.length]).toEqual([
      "<html>v2</html>",
      "<html>v2</html>",
      2,
    ]);
  });

  test("shows a failed export in the page, and the next page load exports again", async () => {
    const exporter = exportViewer((_, run) =>
      run === 1 ? new Error("Fresh ERD export failed: config error") : "<html>v2</html>",
    );
    const handler = createErdUiHandler({ exportViewer: exporter.run });

    const failed = await handler(new Request(root), context);
    const failedHtml = await failed.text();
    const retried = await handler(new Request(root), context);

    expect([failed.status, failed.headers.get("content-type")]).toEqual([
      500,
      "text/html; charset=utf-8",
    ]);
    expect(loadErrorOf(failedHtml)).toBe("Fresh ERD export failed: config error");
    expect(failedHtml).toContain('id="erd-studio-links"');
    expect([retried.status, await retried.text()]).toEqual([200, "<html>v2</html>"]);
  });

  test("tells the viewer where Studio's Data flow tab is and how to load the ERD again", async () => {
    const handler = createErdUiHandler({
      exportViewer: exportViewer(() => "<html><body>viewer</body></html>").run,
    });

    const response = await handler(new Request(root), context);

    expect(await response.text()).toBe(
      '<html><body>viewer<script type="application/json" id="erd-studio-links">{"dataFlow":"/data-flow","reload":"./?fresh=1"}</script>\n  </body></html>',
    );
  });

  test("adds no Studio links when the viewer is not mounted in Studio", async () => {
    const handler = createErdUiHandler({
      exportViewer: exportViewer(() => "<html><body>viewer</body></html>").run,
    });

    const response = await handler(new Request(root), { basePath: "/" });

    expect(await response.text()).toBe("<html><body>viewer</body></html>");
  });

  test("stops the export in progress and removes its directory when Studio closes the handler", async () => {
    const outputDirs: string[] = [];
    const signals: (AbortSignal | undefined)[] = [];
    const handler = createErdUiHandler({
      exportViewer: (outputDir, signal) => {
        outputDirs.push(outputDir);
        signals.push(signal);
        return new Promise((_, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("aborted")));
        });
      },
    });

    handler.close();

    expect(signals[0]?.aborted).toBe(true);
    await vi.waitFor(() => expect(fs.existsSync(outputDirs[0]!)).toBe(false));
  });

  test("exports into a directory of its own each time, so overlapping exports cannot delete each other's output", async () => {
    const exporter = exportViewer((outputDir) => outputDir);
    const handler = createErdUiHandler({ exportViewer: exporter.run });

    await Promise.all([handler(new Request(fresh), context), handler(new Request(fresh), context)]);

    expect(new Set(exporter.outputDirs).size).toBe(3);
  });

  test("removes the export directory once the page is read, leaving the project's own .tailor/erd untouched", async () => {
    const exporter = exportViewer(() => "<html></html>");
    const handler = createErdUiHandler({ exportViewer: exporter.run });

    await handler(new Request(root), context);

    expect(fs.existsSync(exporter.outputDirs[0]!)).toBe(false);
  });

  test("removes the export directory when the export fails", async () => {
    const exporter = exportViewer(() => new Error("export failed"));
    const handler = createErdUiHandler({ exportViewer: exporter.run });

    await handler(new Request(root), context);

    expect(fs.existsSync(exporter.outputDirs[0]!)).toBe(false);
  });

  test("shows a clear message when the project has no TailorDB namespace", async () => {
    const handler = createErdUiHandler({ exportViewer: async () => [] });

    const response = await handler(new Request(root), context);

    expect(loadErrorOf(await response.text())).toBe("No TailorDB namespaces found in config.");
  });

  test("answers HEAD without exporting again or sending a body", async () => {
    const exporter = exportViewer(() => "<html></html>");
    const handler = createErdUiHandler({ exportViewer: exporter.run });

    const response = await handler(new Request(root, { method: "HEAD" }), context);

    expect([response.status, await response.text(), exporter.outputDirs.length]).toEqual([
      200,
      "",
      1,
    ]);
  });

  test("rejects methods that change state", async () => {
    const handler = createErdUiHandler({ exportViewer: exportViewer(() => "").run });

    const response = await handler(new Request(root, { method: "POST" }), context);

    expect([response.status, response.headers.get("allow")]).toEqual([405, "GET, HEAD"]);
  });

  test("returns 404 for any path other than the root", async () => {
    const handler = createErdUiHandler({ exportViewer: exportViewer(() => "").run });

    const response = await handler(new Request(`${root}other`), context);

    expect(response.status).toBe(404);
  });
});
