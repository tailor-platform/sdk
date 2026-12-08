import { analyzeInChildProcess } from "./fresh-analysis";
import { renderViewerHtml, type ViewerAssets } from "./viewer";
import type { AppGraph } from "@tailor-platform/sdk/cli";

const STUDIO_MOUNT = /plugins\/architecture\/$/;
const ERD_TAB_ID = "tailordb-erd";

interface UiHandlerContext {
  basePath: string;
}

type UiHandler = (request: Request, context: UiHandlerContext) => Promise<Response>;

export interface ArchitectureUiOptions {
  analyze: (signal?: AbortSignal) => Promise<AppGraph>;
  /**
   * Analyze as soon as the handler is created and answer plain `/graph.json` requests with
   * that result. `/graph.json?fresh=1` analyzes again and replaces it. A failed analysis
   * is dropped, so the next plain request analyzes again.
   */
  analyzeOnStart?: boolean;
  /** Viewer assets; defaults to the ones built into the package. */
  assets?: ViewerAssets;
}

const NO_CACHE = { "cache-control": "no-cache" };

// Studio serves a tab at `/<id>` and its UI at `/plugins/<id>/`.
function erdHrefOf(basePath: string): string | undefined {
  return STUDIO_MOUNT.test(basePath)
    ? `${basePath.replace(STUDIO_MOUNT, "")}${ERD_TAB_ID}`
    : undefined;
}

function errorResponse(error: unknown): Response {
  return Response.json(
    { error: error instanceof Error ? error.message : String(error) },
    { status: 500, headers: NO_CACHE },
  );
}

async function untilTurnOrAbort(turn: Promise<void>, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  let onAbort = () => {};
  const aborted = new Promise<void>((resolve) => {
    onAbort = resolve;
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([turn, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
  signal.throwIfAborted();
}

/**
 * Create the handler that `tailor studio` mounts as the Architecture tab, and that
 * `tailor architecture serve` serves at `/`. `/` answers at once with the viewer, which
 * then asks `/graph.json` for the analysis of the local definition; the Studio profile
 * selection is not used. Under Studio, a type links to its ERD tab. Analyses run one at a
 * time: a request waits until the previous analysis has settled, and leaves the queue
 * without analyzing when it is aborted while waiting.
 * @param options - Analysis and viewer assets, replaceable for tests
 * @returns A Web-standard request handler
 */
export function createArchitectureUiHandler(options: ArchitectureUiOptions): UiHandler {
  let previousAnalysis: Promise<void> = Promise.resolve();
  let latest: Promise<AppGraph> | undefined;

  async function analyzeInTurn(signal?: AbortSignal): Promise<AppGraph> {
    const turn = previousAnalysis;
    let release = () => {};
    previousAnalysis = new Promise((resolve) => {
      release = resolve;
    });
    try {
      if (signal) await untilTurnOrAbort(turn, signal);
      else await turn;
    } catch (error) {
      void turn.then(release);
      throw error;
    }
    try {
      return await options.analyze(signal);
    } finally {
      release();
    }
  }

  function remember(analysis: Promise<AppGraph>): Promise<AppGraph> {
    latest = analysis;
    analysis.catch(() => {
      if (latest === analysis) latest = undefined;
    });
    return analysis;
  }

  if (options.analyzeOnStart) void remember(analyzeInTurn());

  return async (request, { basePath }) => {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET, HEAD" } });
    }
    const { pathname, searchParams } = new URL(request.url);
    if (pathname !== "/" && pathname !== "/graph.json") {
      return new Response("Not Found", { status: 404 });
    }

    if (pathname === "/") {
      const headers = { ...NO_CACHE, "content-type": "text/html; charset=utf-8" };
      if (request.method === "HEAD") return new Response(null, { status: 200, headers });
      const erdHref = erdHrefOf(basePath);
      const html = renderViewerHtml(undefined, options.assets, erdHref ? { erdHref } : {});
      return new Response(html, { status: 200, headers });
    }

    if (request.method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: { ...NO_CACHE, "content-type": "application/json" },
      });
    }
    try {
      if (options.analyzeOnStart && searchParams.get("fresh") !== "1") {
        try {
          if (latest) return Response.json(await latest, { headers: NO_CACHE });
        } catch {
          // the failed start analysis is dropped; analyze for this request below
        }
        return Response.json(await remember(analyzeInTurn(request.signal)), { headers: NO_CACHE });
      }
      const analysis = analyzeInTurn(request.signal);
      if (options.analyzeOnStart) void remember(analysis);
      return Response.json(await analysis, { headers: NO_CACHE });
    } catch (error) {
      return errorResponse(error);
    }
  };
}

export default createArchitectureUiHandler({
  analyzeOnStart: true,
  analyze: (signal) => analyzeInChildProcess(signal ? { signal } : {}),
});
