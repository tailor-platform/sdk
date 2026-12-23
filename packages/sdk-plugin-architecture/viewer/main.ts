import { buildDiagram, type DiagramLimit } from "./diagram-model";
import { PAGE } from "./diagram-render";
import { h } from "./dom";
import { GRAPH_ELEMENT_ID, OPTIONS_ELEMENT_ID } from "./embedded-ids";
import {
  ARCHITECTURE_HASH,
  buildFlowView,
  buildFunctionsView,
  DATA_FLOW_HASH,
  flowHash,
  inPageFlowHash,
  parseFlowHash,
  screenOfHash,
} from "./flow-model";
import { DATA_FLOW_PAGE, renderFlow, renderFunctions } from "./flow-render";
import { buildView } from "./model";
import {
  keepScroll,
  pageOf,
  renderStatus,
  type Handlers,
  type PageSpec,
  type Status,
} from "./page";
import { ARCHITECTURE_PAGE, render } from "./render";
import type { ViewerOptions } from "../src/viewer";
import type { AppGraph } from "@tailor-platform/sdk/cli";

const POLL_INTERVAL_MS = 1500;

type Screen = "architecture" | "dataFlow";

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

const appRoot = document.getElementById("app") ?? document.body;
let graph: AppGraph | undefined;
let embeddedError: string | undefined;
let options: ViewerOptions = {};
try {
  graph = embedded<AppGraph>(GRAPH_ELEMENT_ID);
  options = embedded<ViewerOptions>(OPTIONS_ELEMENT_ID) ?? {};
} catch (error) {
  embeddedError = `The architecture graph embedded in this page is not valid: ${messageOf(error)}`;
}
const both = options.view === "both";
const specs: Record<Screen, PageSpec> = both
  ? {
      architecture: {
        ...ARCHITECTURE_PAGE,
        switchTo: { label: DATA_FLOW_PAGE.title, href: DATA_FLOW_HASH },
      },
      dataFlow: {
        ...DATA_FLOW_PAGE,
        switchTo: { label: ARCHITECTURE_PAGE.title, href: ARCHITECTURE_HASH },
      },
    }
  : { architecture: ARCHITECTURE_PAGE, dataFlow: DATA_FLOW_PAGE };
// A page keeps the spec it is first built with, so each screen gets its own root, and its page
// is built from `specs` before the screen's renderer asks for it.
const roots: Record<Screen, HTMLElement> = both
  ? { architecture: appRoot.appendChild(h("div")), dataFlow: appRoot.appendChild(h("div")) }
  : { architecture: appRoot, dataFlow: appRoot };
const fetched = graph === undefined && embeddedError === undefined;
let shown: string | undefined;
let status: Status = { kind: "loading" };

function currentScreen(): Screen {
  if (both) return screenOfHash(location.hash);
  return options.view === "dataFlow" ? "dataFlow" : "architecture";
}

function rootOf(screen: Screen): HTMLElement {
  if (both) {
    roots.architecture.hidden = screen !== "architecture";
    roots.dataFlow.hidden = screen !== "dataFlow";
  }
  document.title = specs[screen].title;
  pageOf(roots[screen], specs[screen]);
  return roots[screen];
}

function showStatus(next: Status): void {
  status = next;
  const screen = currentScreen();
  renderStatus(rootOf(screen), specs[screen], status);
}

function showError(message: string): void {
  shown = `error:${message}`;
  showStatus({
    kind: "error",
    message,
    ...(fetched && {
      retry: () => {
        showStatus({ kind: "loading" });
        void load(true);
      },
    }),
  });
}

function show(): void {
  const screen = currentScreen();
  const root = rootOf(screen);
  if (!graph) {
    renderStatus(root, specs[screen], status);
    return;
  }
  keepScroll(root, () => draw(screen, root));
}

function draw(screen: Screen, root: HTMLElement): void {
  if (!graph) return;
  const current = graph;
  try {
    if (screen === "dataFlow") {
      const state = parseFlowHash(location.hash);
      const diagram = (
        selected: string,
        leftOut: Set<string>,
        expanded: DiagramLimit["expanded"],
      ) => buildDiagram(current, selected, leftOut, { steps: 2, fan: 6, page: PAGE, expanded });
      if (state.byFunction === true) {
        renderFunctions(root, buildFunctionsView(graph, state), state, flowHandlers, diagram);
        return;
      }
      renderFlow(
        root,
        buildFlowView(graph, {
          ...state,
          ...(options.erdHref !== undefined && { erdHref: options.erdHref }),
        }),
        state,
        flowHandlers,
        diagram,
      );
    } else {
      render(root, buildView(graph, both ? "" : options.dataFlowHref), handlers);
    }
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
const flowHandlers = {
  ...handlers,
  navigate: (hash: Parameters<typeof flowHash>[0]) => {
    location.hash = both ? inPageFlowHash(hash) : flowHash(hash);
  },
};

if (both || options.view === "dataFlow") addEventListener("hashchange", show);

if (embeddedError !== undefined) {
  showError(embeddedError);
} else if (graph) {
  show();
} else {
  showStatus({ kind: "loading" });
  await load();
  if (new URLSearchParams(location.search).get("watch") === "1") {
    setTimeout(() => void poll(), POLL_INTERVAL_MS);
  }
}
