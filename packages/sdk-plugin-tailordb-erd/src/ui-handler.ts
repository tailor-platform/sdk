import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "pathe";
import { buildViewerHtml } from "./viewer";
import type { ErdBuildResult } from "./export";

const STUDIO_MOUNT = /plugins\/[^/]+\/?$/;
const DATA_FLOW_TAB_ID = "data-flow";

interface UiHandlerContext {
  basePath: string;
}

type UiHandler = (request: Request, context: UiHandlerContext) => Promise<Response>;

export type ErdUiHandler = UiHandler & { close: () => Promise<void> };

interface ErdUiHandlerOptions {
  exportViewer: (outputDir: string, signal: AbortSignal) => Promise<ErdBuildResult[]>;
}

// Studio serves a tab at `/<id>` and its UI at `/plugins/<id>/`.
function withStudioLinks(html: string, basePath: string): string {
  if (!STUDIO_MOUNT.test(basePath)) return html;
  const links = {
    dataFlow: `${basePath.replace(STUDIO_MOUNT, "")}${DATA_FLOW_TAB_ID}`,
    reload: "./?fresh=1",
  };
  const block = `<script type="application/json" id="erd-studio-links">${JSON.stringify(links).replaceAll("<", "\\u003c")}</script>`;
  const end = html.lastIndexOf("</body>");
  return end === -1 ? html : `${html.slice(0, end)}${block}\n  ${html.slice(end)}`;
}

async function exportPage(
  exportViewer: ErdUiHandlerOptions["exportViewer"],
  signal: AbortSignal,
): Promise<string> {
  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), "tailordb-erd-"));
  try {
    const [primary] = await exportViewer(outputDir, signal);
    if (!primary) {
      throw new Error("No TailorDB namespaces found in config.");
    }
    return fs.readFileSync(path.join(primary.distDir, "index.html"), "utf8");
  } finally {
    fs.rmSync(outputDir, { recursive: true, force: true });
  }
}

/**
 * Create the handler that `tailor studio` mounts as the ERD tab. It exports the ERD as soon as it
 * is created and answers `/` with that export; `/?fresh=1` exports again and replaces it. A failed
 * export is shown in the page and dropped, so the next request exports again.
 * @param options - Viewer exporter, replaceable for tests
 * @returns A Web-standard request handler, with `close` to stop running exports and wait for them
 */
export function createErdUiHandler(options: ErdUiHandlerOptions): ErdUiHandler {
  const shutdown = new AbortController();
  const running = new Set<Promise<string>>();
  let latest: Promise<string> | undefined;

  function startExport(): Promise<string> {
    const page = exportPage(options.exportViewer, shutdown.signal);
    latest = page;
    running.add(page);
    page
      .catch(() => {
        if (latest === page) latest = undefined;
      })
      .finally(() => running.delete(page));
    return page;
  }

  void startExport();

  const handler: UiHandler = async (request, { basePath }) => {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET, HEAD" } });
    }
    const { pathname, searchParams } = new URL(request.url);
    if (pathname !== "/") {
      return new Response("Not Found", { status: 404 });
    }

    const headers = { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" };
    if (request.method === "HEAD") {
      return new Response(null, { status: 200, headers });
    }

    try {
      const html = await (searchParams.get("fresh") === "1"
        ? startExport()
        : (latest ?? startExport()));
      return new Response(withStudioLinks(html, basePath), { status: 200, headers });
    } catch (error) {
      const loadError = error instanceof Error ? error.message : String(error);
      return new Response(withStudioLinks(buildViewerHtml({ loadError }), basePath), {
        status: 500,
        headers,
      });
    }
  };

  return Object.assign(handler, {
    close: async () => {
      shutdown.abort();
      await Promise.allSettled(running);
    },
  });
}
