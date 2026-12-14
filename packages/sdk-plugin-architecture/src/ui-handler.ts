import { renderViewerHtml, type ViewerAssets, type ViewerOptions } from "./viewer";
import type { AppGraph } from "@tailor-platform/sdk/cli";

const STUDIO_MOUNT = /plugins\/[^/]+\/$/;
const ERD_TAB_ID = "tailordb-erd";
const DATA_FLOW_TAB_ID = "data-flow";

export type UiHandler = (request: Request, context: { basePath: string }) => Promise<Response>;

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

/** The screens the viewer can show: the overview, or the data flow of one table at a time. */
export type ArchitectureView = "architecture" | "dataFlow";

// Studio serves a tab at `/<id>` and its UI at `/plugins/<id>/`.
function viewerOptions(view: ArchitectureView, basePath: string): ViewerOptions {
  if (!STUDIO_MOUNT.test(basePath)) return {};
  const studioRoot = basePath.replace(STUDIO_MOUNT, "");
  return view === "dataFlow"
    ? { view, erdHref: `${studioRoot}${ERD_TAB_ID}` }
    : { dataFlowHref: `${studioRoot}${DATA_FLOW_TAB_ID}` };
}

function errorResponse(error: unknown): Response {
  return Response.json(
    { error: error instanceof Error ? error.message : String(error) },
    { status: 500, headers: NO_CACHE },
  );
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("The request was aborted");
}

async function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw abortError(signal);
  let onAbort = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(abortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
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
 * Create the handlers that `tailor studio` mounts as the Architecture and Data flow tabs; the
 * Architecture one is also what `tailor architecture serve` serves at `/`. `/` answers at
 * once with the viewer, which then asks `/graph.json` for the analysis of the local
 * definition; the Studio profile selection is not used. Both handlers share one analysis.
 * Under Studio, the overview links to the Data flow tab and the Data flow tab to the ERD
 * tab. Analyses run one at a time: a request waits until the previous analysis has
 * settled, and leaves the queue without analyzing when it is aborted while waiting.
 * @param options - Analysis and viewer assets, replaceable for tests
 * @returns A Web-standard request handler for each view
 */
export function createArchitectureUiHandlers(
  options: ArchitectureUiOptions,
): Record<ArchitectureView, UiHandler> {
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

  async function sharedAnalysis(signal: AbortSignal): Promise<AppGraph> {
    const started = latest;
    if (started) {
      try {
        return await untilAborted(started, signal);
      } catch (error) {
        if (signal.aborted) throw error;
      }
    }
    return untilAborted(latest ?? remember(analyzeInTurn()), signal);
  }

  if (options.analyzeOnStart) void remember(analyzeInTurn());

  const handlerFor =
    (view: ArchitectureView): UiHandler =>
    async (request, { basePath }) => {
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
        const html = renderViewerHtml(undefined, options.assets, viewerOptions(view, basePath));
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
          return Response.json(await sharedAnalysis(request.signal), { headers: NO_CACHE });
        }
        const analysis = analyzeInTurn(request.signal);
        if (options.analyzeOnStart) void remember(analysis);
        return Response.json(await analysis, { headers: NO_CACHE });
      } catch (error) {
        return errorResponse(error);
      }
    };

  return { architecture: handlerFor("architecture"), dataFlow: handlerFor("dataFlow") };
}

/**
 * Create the Architecture handler alone; see {@link createArchitectureUiHandlers}.
 * @param options - Analysis and viewer assets, replaceable for tests
 * @returns A Web-standard request handler for the overview
 */
export function createArchitectureUiHandler(options: ArchitectureUiOptions): UiHandler {
  return createArchitectureUiHandlers(options).architecture;
}
