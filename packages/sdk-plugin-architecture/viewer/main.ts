import { GRAPH_ELEMENT_ID } from "./embedded-ids";
import { buildView } from "./model";
import { render, renderStatus, type Handlers } from "./render";
import type { AppGraph } from "@tailor-platform/sdk/cli";

const POLL_INTERVAL_MS = 1500;

function embedded<T>(id: string): T | undefined {
  const text = document.getElementById(id)?.textContent;
  return text ? (JSON.parse(text) as T) : undefined;
}

async function fetchGraph(fresh = false): Promise<AppGraph> {
  const response = await fetch(fresh ? "graph.json?fresh=1" : "graph.json", { cache: "no-store" });
  if (response.ok) return (await response.json()) as AppGraph;
  const body: unknown = await response.json().catch(() => undefined);
  const message =
    typeof body === "object" && body !== null && "error" in body && typeof body.error === "string"
      ? body.error
      : `Failed to load graph.json (${response.status})`;
  throw new Error(message);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const root = document.getElementById("app") ?? document.body;
let graph: AppGraph | undefined;
let embeddedError: string | undefined;
try {
  graph = embedded<AppGraph>(GRAPH_ELEMENT_ID);
} catch (error) {
  embeddedError = `The architecture graph embedded in this page is not valid: ${messageOf(error)}`;
}
const fetched = graph === undefined && embeddedError === undefined;
let shown: string | undefined;

function showError(message: string): void {
  shown = `error:${message}`;
  renderStatus(root, {
    kind: "error",
    message,
    ...(fetched && {
      retry: () => {
        renderStatus(root, { kind: "loading" });
        void load(true);
      },
    }),
  });
}

function show(): void {
  if (!graph) return;
  try {
    render(root, buildView(graph), handlers);
  } catch (error) {
    showError(`The architecture graph could not be displayed: ${messageOf(error)}`);
  }
}

function showGraph(next: AppGraph): void {
  graph = next;
  shown = `graph:${JSON.stringify(next)}`;
  show();
}

async function load(fresh = false): Promise<void> {
  try {
    showGraph(await fetchGraph(fresh));
  } catch (error) {
    showError(messageOf(error));
  }
}

async function poll(): Promise<void> {
  try {
    const next = await fetchGraph();
    if (shown !== `graph:${JSON.stringify(next)}`) showGraph(next);
  } catch (error) {
    if (shown !== `error:${messageOf(error)}`) showError(messageOf(error));
  }
  setTimeout(() => void poll(), POLL_INTERVAL_MS);
}

const handlers: Handlers = fetched ? { refresh: () => void load(true) } : {};

if (embeddedError !== undefined) {
  showError(embeddedError);
} else if (graph) {
  show();
} else {
  renderStatus(root, { kind: "loading" });
  await load();
  if (new URLSearchParams(location.search).get("watch") === "1") {
    setTimeout(() => void poll(), POLL_INTERVAL_MS);
  }
}
