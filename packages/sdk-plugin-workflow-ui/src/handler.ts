import * as path from "pathe";
import { serveAsset } from "./assets";
import type { CatalogWorkflow } from "./catalog-model";
import type { CatalogState, PageEvents } from "./protocol";
import type { Runs } from "./runs";

export type WorkflowHandler = ((request: Request) => Promise<Response>) & { close: () => void };

interface WorkflowHandlerOptions {
  runs: Runs;
  loadCatalog: (signal: AbortSignal) => Promise<CatalogWorkflow[]>;
  /** Directory the files of the catalog are relative to */
  projectDir: string;
  loadPage: () => Promise<string>;
  /** Directory the page's `assets/` files are served from */
  assetsDir?: string;
}

const encoder = new TextEncoder();

function text(message: string, status: number): Response {
  return new Response(`${message}\n`, { status });
}

async function readBody(request: Request): Promise<Record<string, unknown>> {
  try {
    const body: unknown = await request.json();
    return typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * Create the handler of the Workflow tab. It serves the page, streams the workflows and runs to
 * it, and takes refresh, run and stop from it.
 * @param options - The page, the runs and how the workflows are read
 * @returns A Web-standard request handler for the shell, with a `close` for shutdown
 */
export function createWorkflowHandler(options: WorkflowHandlerOptions): WorkflowHandler {
  const { runs } = options;
  const closed = new AbortController();
  const connections = new Set<<K extends keyof PageEvents>(name: K, data: PageEvents[K]) => void>();
  let catalog: CatalogState = { status: "loading", workflows: [] };
  let reading: Promise<void> | undefined;
  let outdated = false;
  let requested = false;

  function setCatalog(next: CatalogState) {
    catalog = next;
    for (const send of connections) send("catalog", next);
  }

  async function read(): Promise<void> {
    do {
      outdated = false;
      setCatalog({ status: "loading", workflows: catalog.workflows });
      try {
        setCatalog({ status: "ready", workflows: await options.loadCatalog(closed.signal) });
      } catch (error) {
        setCatalog({
          status: "error",
          workflows: catalog.workflows,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    } while (outdated && !closed.signal.aborted);
    reading = undefined;
  }

  /** Reads the workflows, once more when the files may have changed while a read was going. */
  function refresh(): Promise<void> {
    requested = true;
    if (reading) outdated = true;
    reading ??= read();
    return reading;
  }

  function events(signal: AbortSignal): Response {
    let cleanup = () => {};
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = <K extends keyof PageEvents>(name: K, data: PageEvents[K]) => {
          try {
            controller.enqueue(encoder.encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`));
          } catch {
            // the page is gone
          }
        };
        send("state", { catalog, runs: runs.list() });
        connections.add(send);
        const unsubscribe = runs.subscribe((run) => send("run", run));
        cleanup = () => {
          unsubscribe();
          connections.delete(send);
          try {
            controller.close();
          } catch {
            // already closed
          }
        };
        signal.addEventListener("abort", cleanup, { once: true });
      },
      cancel() {
        cleanup();
      },
    });
    return new Response(body, {
      headers: { "content-type": "text/event-stream", "cache-control": "no-store" },
    });
  }

  async function run(request: Request): Promise<Response> {
    const { workflow, job, arg } = await readBody(request);
    if (typeof arg !== "string") return text("`arg` must be a string.", 400);
    const found = catalog.workflows
      .find((entry) => entry.name === workflow)
      ?.jobs.find((entry) => entry.name === job);
    if (!found) return text("No such job. Reload the workflows and try again.", 404);
    const result = runs.start({
      workflow: workflow as string,
      job: found.name,
      file: path.resolve(options.projectDir, found.file),
      argText: arg,
    });
    return result.ok ? Response.json({ id: result.id }) : text(result.message, 409);
  }

  const handle = async (request: Request): Promise<Response> => {
    const { pathname } = new URL(request.url);
    const method = request.method.toUpperCase();

    if (method === "GET" || method === "HEAD") {
      if (pathname === "/events") {
        if (!requested) void refresh();
        return events(request.signal);
      }
      if (pathname === "/") {
        void refresh();
        return new Response(await options.loadPage(), {
          headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
        });
      }
      if (pathname.startsWith("/assets/") && options.assetsDir !== undefined) {
        return serveAsset(options.assetsDir, pathname.slice("/assets/".length));
      }
    }
    if (method === "POST") {
      if (pathname === "/refresh") {
        await refresh();
        return new Response(null, { status: 204 });
      }
      if (pathname === "/run") return run(request);
      if (pathname === "/stop") {
        const { id } = await readBody(request);
        if (typeof id !== "string") return text("`id` must be a string.", 400);
        runs.stop(id);
        return new Response(null, { status: 204 });
      }
    }
    return new Response("Not Found\n", { status: 404 });
  };

  return Object.assign(handle, {
    close: () => {
      closed.abort();
      connections.clear();
    },
  });
}
