import { flag, h, icon, lineSample } from "./dom";
import { drawEdges, edgeLayer, type CardAnchor } from "./edges";
import { KIND_STYLE } from "./icons";
import { pageOf, resetPage, type Handlers, type Page, type PageSpec } from "./page";
import type { CardView, View } from "./model";

export const ARCHITECTURE_PAGE: PageSpec = {
  title: "Architecture",
  band: "Legend",
};

function legend(view: View): HTMLElement[] {
  return [
    ...view.kinds.map((kind) =>
      h("span", { class: "key" }, icon(kind, true), KIND_STYLE[kind].label),
    ),
    h(
      "span",
      { class: "lines" },
      h("span", { class: "key" }, lineSample(false), "Declared in config"),
      h("span", { class: "key" }, lineSample(true), "Found in code"),
    ),
  ];
}

function cardElement(card: CardView): HTMLElement {
  const content = [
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
  ];
  const attrs = { class: "node", style: `--tc: var(${KIND_STYLE[card.kind].colorVar})` };
  return card.href === undefined
    ? h("div", attrs, ...content)
    : h("a", { ...attrs, class: "node link", href: card.href, target: "_top" }, ...content);
}

function diagram(view: View, page: Page): HTMLElement {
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
  page.observer?.disconnect();
  page.observer = new ResizeObserver(() => drawEdges(svg, graph, view.edges, anchors));
  page.observer.observe(graph);
  return graph;
}

/**
 * Render the architecture overview. The header is built once per root and updated in place.
 * @param root - Element the screen is rendered into
 * @param view - View derived by `buildView`
 * @param handlers - Callbacks for user interaction
 */
export function render(root: HTMLElement, view: View, handlers: Handlers): void {
  const page = pageOf(root, ARCHITECTURE_PAGE);
  const refreshFocused = document.activeElement === page.refresh;
  resetPage(page, handlers);
  page.band.className = "band legend";
  page.band.replaceChildren(...legend(view));
  page.body.replaceChildren(diagram(view, page));
  if (refreshFocused) page.refresh.focus({ preventScroll: true });
}
