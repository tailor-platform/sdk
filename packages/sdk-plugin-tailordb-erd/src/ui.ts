import * as fs from "node:fs";
import * as os from "node:os";
import { fileURLToPath } from "node:url";
import * as path from "pathe";
import { runFreshErdExport } from "./serve";
import type { ErdBuildResult } from "./export";

const CLI_ENTRY = fileURLToPath(new URL("../bin/cli.mjs", import.meta.url));
const STUDIO_MOUNT = /plugins\/[^/]+\/?$/;
const DATA_FLOW_TAB_ID = "data-flow";

interface UiHandlerContext {
  basePath: string;
}

type UiHandler = (request: Request, context: UiHandlerContext) => Promise<Response>;

interface ErdUiHandlerOptions {
  exportViewer: (outputDir: string, signal?: AbortSignal) => Promise<ErdBuildResult[]>;
}

// Studio serves a tab at `/<id>` and its UI at `/plugins/<id>/`.
function withStudioLinks(html: string, basePath: string): string {
  if (!STUDIO_MOUNT.test(basePath)) return html;
  const links = { dataFlow: `${basePath.replace(STUDIO_MOUNT, "")}${DATA_FLOW_TAB_ID}` };
  const block = `<script type="application/json" id="erd-studio-links">${JSON.stringify(links).replaceAll("<", "\\u003c")}</script>`;
  const end = html.lastIndexOf("</body>");
  return end === -1 ? html : `${html.slice(0, end)}${block}\n  ${html.slice(end)}`;
}

function exportViewerFromProject(
  outputDir: string,
  signal?: AbortSignal,
): Promise<ErdBuildResult[]> {
  return runFreshErdExport({ cliEntry: CLI_ENTRY, outputDir, ...(signal ? { signal } : {}) });
}

/**
 * Create the handler that `tailor studio` mounts as the ERD tab.
 * @param options - Viewer exporter, replaceable for tests
 * @returns A Web-standard request handler
 */
export function createErdUiHandler(options: ErdUiHandlerOptions): UiHandler {
  return async (request, { basePath }) => {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET, HEAD" } });
    }
    if (new URL(request.url).pathname !== "/") {
      return new Response("Not Found", { status: 404 });
    }

    const headers = { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" };
    if (request.method === "HEAD") {
      return new Response(null, { status: 200, headers });
    }

    const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), "tailordb-erd-"));
    try {
      const [primary] = await options.exportViewer(outputDir, request.signal);
      if (!primary) {
        throw new Error("No TailorDB namespaces found in config.");
      }
      const html = fs.readFileSync(path.join(primary.distDir, "index.html"), "utf8");
      return new Response(withStudioLinks(html, basePath), { status: 200, headers });
    } finally {
      fs.rmSync(outputDir, { recursive: true, force: true });
    }
  };
}

export default createErdUiHandler({ exportViewer: exportViewerFromProject });
