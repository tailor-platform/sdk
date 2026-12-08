import { RotateCw } from "lucide-static";
import { flag, h, icon, lineSample, onClick } from "./dom";
import { drawEdges, edgeLayer, type CardAnchor } from "./edges";
import { KIND_STYLE } from "./icons";
import type { CardView, View } from "./model";

export interface Handlers {
  /** Re-analyze the project. Omitted when the graph is embedded in the page, which hides the button. */
  refresh?(): void;
}

export type Status =
  | { kind: "loading" }
  | {
      kind: "error";
      message: string;
      /** Load the graph again. Omitted when there is nothing to fetch, which hides `Retry`. */
      retry?: () => void;
    };

interface Shell {
  refresh: HTMLButtonElement;
  legend: HTMLElement;
  body: HTMLElement;
  handlers?: Handlers;
  observer?: ResizeObserver;
}

const REFRESH_LABEL = "Analyze again";

const shells = new WeakMap<HTMLElement, Shell>();

function refreshButton(shell: () => Shell): HTMLButtonElement {
  const button = h("button", {
    class: "studio-button icon-button refresh",
    type: "button",
    "aria-label": REFRESH_LABEL,
    title: REFRESH_LABEL,
    hidden: "",
  });
  button.innerHTML = RotateCw.trim();
  button.querySelector("svg")?.setAttribute("aria-hidden", "true");
  return onClick(button, () => {
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    shell().handlers?.refresh?.();
  });
}

function shellOf(root: HTMLElement): Shell {
  const existing = shells.get(root);
  if (existing) return existing;
  const shell: Shell = {
    refresh: refreshButton(() => shell),
    legend: h("div", { class: "legend", role: "group", "aria-label": "Legend" }),
    body: h("div", { class: "view" }),
  };
  root.replaceChildren(
    h(
      "div",
      { class: "shell" },
      h(
        "header",
        { class: "ctx studio-page-header" },
        h(
          "div",
          { class: "studio-page-heading" },
          h(
            "div",
            { class: "studio-page-title-row" },
            h("h1", { class: "studio-page-title" }, "Architecture"),
            h(
              "span",
              {
                class: "studio-pill",
                title: "Read from tailor.config.ts and your code, not from a deployed workspace",
              },
              "Local definition",
            ),
          ),
        ),
        h("span", { class: "studio-spacer" }),
        shell.refresh,
      ),
      shell.legend,
      shell.body,
    ),
  );
  shells.set(root, shell);
  return shell;
}

function updateHeader(shell: Shell, view: View | undefined): void {
  shell.refresh.hidden = shell.handlers?.refresh === undefined;
  shell.refresh.disabled = false;
  shell.refresh.removeAttribute("aria-busy");
  shell.legend.replaceChildren(
    ...(view
      ? [
          ...view.kinds.map((kind) =>
            h("span", { class: "key" }, icon(kind, true), KIND_STYLE[kind].label),
          ),
          h(
            "span",
            { class: "lines" },
            h("span", { class: "key" }, lineSample(false), "Declared in config"),
            h("span", { class: "key" }, lineSample(true), "Found in code"),
          ),
        ]
      : []),
  );
}

function cardElement(card: CardView): HTMLElement {
  return h(
    "div",
    { class: "node", style: `--tc: var(${KIND_STYLE[card.kind].colorVar})` },
    icon(card.kind),
    h(
      "span",
      { class: "ntext" },
      h(
        "span",
        { class: "name", title: card.title },
        h("span", { class: "label" }, card.title),
        card.flagged && flag(),
      ),
      h("span", { class: "meta" }, card.meta),
    ),
  );
}

function diagram(view: View, shell: Shell): HTMLElement {
  const anchors = new Map<string, CardAnchor>();
  const svg = edgeLayer();
  const graph = h(
    "div",
    { class: "graph" },
    svg,
    ...view.columns.map((column, index) =>
      h(
        "section",
        { class: "col", "aria-label": column.title },
        h("h2", { class: "cap" }, column.title),
        ...column.cards.map((card) => {
          const box = cardElement(card);
          anchors.set(card.id, { column: index, box });
          return box;
        }),
      ),
    ),
  );
  shell.observer?.disconnect();
  shell.observer = new ResizeObserver(() => drawEdges(svg, graph, view.edges, anchors));
  shell.observer.observe(graph);
  return graph;
}

/**
 * Render the architecture overview. The header is built once per root and updated in place.
 * @param root - Element the screen is rendered into
 * @param view - View derived by `buildView`
 * @param handlers - Callbacks for user interaction
 */
export function render(root: HTMLElement, view: View, handlers: Handlers): void {
  const shell = shellOf(root);
  const refreshFocused = document.activeElement === shell.refresh;
  shell.handlers = handlers;
  updateHeader(shell, view);
  shell.body.replaceChildren(diagram(view, shell));
  if (refreshFocused) shell.refresh.focus({ preventScroll: true });
}

function retryButton(retry: () => void): HTMLButtonElement {
  const button = h("button", { class: "studio-button", type: "button" }, "Retry");
  return onClick(button, () => {
    button.disabled = true;
    button.textContent = "Retrying…";
    retry();
  });
}

/**
 * Render the loading or error state: the header, with a message in place of the diagram.
 * @param root - Element the screen is rendered into
 * @param status - Loading, or an error with its (possibly multi-line) message and a way to retry
 */
export function renderStatus(root: HTMLElement, status: Status): void {
  const shell = shellOf(root);
  updateHeader(shell, undefined);
  shell.refresh.hidden = true;
  shell.observer?.disconnect();
  shell.body.replaceChildren(
    status.kind === "loading"
      ? h("div", { class: "status", role: "status" }, h("p", {}, "Analyzing the project…"))
      : h(
          "div",
          { class: "status", role: "alert" },
          h("h2", {}, "Could not analyze the project"),
          h("pre", {}, status.message),
          status.retry && retryButton(status.retry),
        ),
  );
}
