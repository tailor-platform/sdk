import { GRAPH_ELEMENT_ID, OPTIONS_ELEMENT_ID } from "./embedded-ids";
import { buildView, type Family, type ViewState } from "./model";
import { render, renderStatus, type Handlers } from "./render";
import type { ViewerOptions } from "../src/viewer";
import type { AppGraph } from "@tailor-platform/sdk/cli";

const HASH_KEY = "sel";
const POLL_INTERVAL_MS = 1500;

function selectionFromHash(): string | undefined {
  return new URLSearchParams(location.hash.slice(1)).get(HASH_KEY) ?? undefined;
}

function writeHash(selected: string | undefined): void {
  const hash = selected === undefined ? "" : `#${HASH_KEY}=${encodeURIComponent(selected)}`;
  history.replaceState(null, "", `${location.pathname}${location.search}${hash}`);
}

function toggled<T>(set: ReadonlySet<T>, value: T): Set<T> {
  const next = new Set(set);
  if (!next.delete(value)) next.add(value);
  return next;
}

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
let options: ViewerOptions = {};
try {
  graph = embedded<AppGraph>(GRAPH_ELEMENT_ID);
  options = embedded<ViewerOptions>(OPTIONS_ELEMENT_ID) ?? {};
} catch (error) {
  embeddedError = `The architecture graph embedded in this page is not valid: ${messageOf(error)}`;
}
const fetched = graph === undefined && embeddedError === undefined;
let shown: string | undefined;
let state: ViewState = {
  selected: selectionFromHash(),
  expanded: new Set<string>(),
  hiddenFamilies: new Set<Family>(),
  query: "",
  ...(options.erdHref !== undefined && { erdHref: options.erdHref }),
};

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
    render(root, buildView(graph, state), handlers);
  } catch (error) {
    showError(`The architecture graph could not be displayed: ${messageOf(error)}`);
  }
}

function update(next: Partial<ViewState>): void {
  state = { ...state, ...next };
  show();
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

const handlers: Handlers = {
  select(id) {
    writeHash(id);
    update({ selected: id });
  },
  toggleExpand(cardId) {
    update({ expanded: toggled(state.expanded, cardId) });
  },
  toggleFamily(family) {
    update({ hiddenFamilies: toggled(state.hiddenFamilies, family) });
  },
  search(query) {
    update({ query });
  },
  ...(fetched && { refresh: () => void load(true) }),
};

addEventListener("hashchange", () => update({ selected: selectionFromHash() }));
addEventListener("keydown", (event) => {
  if (event.key === "Escape" && state.selected !== undefined && !event.defaultPrevented) {
    handlers.select(undefined);
  }
});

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
