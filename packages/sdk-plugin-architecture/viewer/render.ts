import { ArrowRight, ExternalLink, X } from "lucide-static";
import { flag, h, icon, lineSample, onClick } from "./dom";
import { drawEdges, edgeLayer, type CardAnchor, type EdgeLook } from "./edges";
import { count } from "./graph";
import { KIND_STYLE } from "./icons";
import { keepScroll, pageOf, resetPage, type Handlers, type Page, type PageSpec } from "./page";
import type { Untraced } from "./graph";
import type { CardView, EdgeLine, EdgeView, View } from "./model";

const TITLE_LINES = 10;
const LINES_PAGE = 100;

function untracedTitle(lines: Untraced[]): string {
  const shown = lines
    .slice(0, TITLE_LINES)
    .map((line) =>
      line.reason === "notAnalyzed"
        ? `${line.source} (not analyzed)`
        : `${line.source} (${line.functions === 1 ? "1 function" : `${line.functions} functions`})`,
    );
  const more = lines.length - shown.length;
  return [
    "The analysis could not tell what these lines use, usually because a name is held in a variable:",
    ...shown,
    ...(more > 0 ? [`and ${more} more`] : []),
  ].join("\n");
}

function undeclaredLabel(names: string[]): string {
  return `Used in code but not declared in tailor.config.ts: ${names.join(", ")}`;
}

export const ARCHITECTURE_PAGE: PageSpec = {
  title: "Architecture",
  band: "Legend",
};

/** What the reader has chosen: a card to keep with its connections, and a line to explain. */
interface Choice {
  card?: string;
  edge?: string;
  /** How many of the chosen line's relations are listed. */
  shown: number;
  /** Text the chosen line's relations are narrowed to. */
  query: string;
}

const choices = new WeakMap<HTMLElement, Choice>();

function edgeKey(edge: EdgeView): string {
  return `${edge.from}\n${edge.to}`;
}

function glyph(svg: string, className: string): HTMLElement {
  const el = h("span", { class: className, "aria-hidden": "true" });
  el.innerHTML = svg.trim();
  return el;
}

function linesLabel(n: number): string {
  return count(n, "relation");
}

interface Screen {
  view: View;
  choice: Choice;
  cards: Map<string, CardView>;
  root: HTMLElement;
  /** Re-render with a changed choice, then focus the first of `focus` that is on screen. */
  choose(next: Partial<Choice>, focus?: string[]): void;
}

function touches(edge: EdgeView, card: string | undefined): boolean {
  return card !== undefined && (edge.from === card || edge.to === card);
}

function look(screen: Screen, edge: EdgeView): EdgeLook {
  const { card, edge: chosen } = screen.choice;
  if (chosen === edgeKey(edge)) return { state: "selected", pill: true };
  if (card === undefined) return { state: chosen === undefined ? "plain" : "dim", pill: false };
  return touches(edge, card) ? { state: "lit", pill: true } : { state: "dim", pill: false };
}

function related(screen: Screen): Set<string> | undefined {
  const { card, edge } = screen.choice;
  if (card === undefined && edge === undefined) return undefined;
  const ids = new Set<string>(card === undefined ? [] : [card]);
  for (const line of screen.view.edges) {
    if (touches(line, card) || edgeKey(line) === edge) {
      ids.add(line.from);
      ids.add(line.to);
    }
  }
  return ids;
}

function legend(screen: Screen): HTMLElement[] {
  const { view, choice } = screen;
  const chosen = choice.card === undefined ? undefined : screen.cards.get(choice.card);
  const links = chosen ? view.edges.filter((edge) => touches(edge, chosen.id)).length : 0;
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
    chosen
      ? h(
          "span",
          { class: "focus-chip" },
          icon(chosen.kind, true),
          h("span", {}, "Showing ", h("b", {}, chosen.title), ` and ${count(links, "connection")}`),
          onClick(
            h(
              "button",
              { class: "studio-button", type: "button", "data-focus": "show-all" },
              "Show all",
              h("kbd", {}, "Esc"),
            ),
            () => screen.choose({ card: undefined, edge: undefined }, [`card:${chosen.id}`]),
          ),
        )
      : h("span", { class: "focus-hint" }, "Click a card to see what it connects to"),
  ];
}

function cardElement(screen: Screen, card: CardView, kept: Set<string> | undefined): HTMLElement {
  const chosen = screen.choice.card === card.id;
  const el = h(
    "button",
    {
      type: "button",
      class: `node${chosen ? " chosen" : ""}${kept && !kept.has(card.id) ? " dim" : ""}`,
      style: `--tc: var(${KIND_STYLE[card.kind].colorVar})`,
      "aria-pressed": String(chosen),
      "data-focus": `card:${card.id}`,
    },
    icon(card.kind),
    h(
      "span",
      { class: "ntext" },
      h(
        "span",
        { class: "name", title: card.title },
        h("span", { class: "label" }, card.title),
        card.undeclared.length > 0 && flag(undeclaredLabel(card.undeclared)),
      ),
      h("span", { class: "meta" }, card.meta),
      card.untraced.length > 0 &&
        h(
          "span",
          { class: "untraced", title: untracedTitle(card.untraced) },
          `${card.untraced.length} ${card.untraced.length === 1 ? "line" : "lines"} not traced`,
        ),
    ),
  );
  return onClick(el, () =>
    screen.choose(
      chosen ? { card: undefined, edge: undefined } : { card: card.id, edge: undefined },
    ),
  );
}

function edgeLabel(screen: Screen, edge: EdgeView): string {
  const name = (id: string) => screen.cards.get(id)?.title ?? id;
  return `${name(edge.from)} to ${name(edge.to)}: ${linesLabel(edge.lines.length)}`;
}

function pillKey(edge: string): string {
  return `pill:${edge}`;
}

/** Where focus goes after the next render, in order of preference, by root. */
const pendingFocus = new WeakMap<HTMLElement, string[]>();

/**
 * Focus the first element of the pending keys that is on screen. Pills are drawn after the
 * render, so until `final` a missing pill keeps the request for the redraw.
 * @param root - Element the screen is rendered into
 * @param final - Whether the pills are drawn
 */
function focusPending(root: HTMLElement, final: boolean): void {
  const keys = pendingFocus.get(root);
  if (!keys) return;
  const all = [...root.querySelectorAll<HTMLElement>("[data-focus]")];
  for (const key of keys) {
    const el = all.find((candidate) => candidate.dataset.focus === key);
    if (el) {
      el.focus({ preventScroll: true });
      pendingFocus.delete(root);
      return;
    }
    if (!final && key.startsWith("pill:")) return;
  }
  if (final) pendingFocus.delete(root);
}

function pickEdge(screen: Screen, edge: EdgeView): void {
  const key = edgeKey(edge);
  if (screen.choice.edge === key) {
    screen.choose({ edge: undefined }, [pillKey(key), `card:${edge.from}`]);
    return;
  }
  const card = touches(edge, screen.choice.card) ? screen.choice.card : undefined;
  screen.choose({ card, edge: key, shown: LINES_PAGE, query: "" }, ["close-line"]);
}

function diagram(screen: Screen, page: Page): HTMLElement {
  const { view } = screen;
  const kept = related(screen);
  const anchors = new Map<string, CardAnchor>();
  const svg = edgeLayer();
  const pills = h("div", { class: "pills" });
  const graph = h(
    "div",
    { class: "graph" },
    svg,
    ...view.columns.map((column, index) =>
      h(
        "section",
        { class: "col", "aria-label": column.title },
        h("h2", { class: "studio-label" }, column.title),
        ...column.cards.map((card) => {
          const box = cardElement(screen, card, kept);
          anchors.set(card.id, { column: index, box });
          return box;
        }),
      ),
    ),
    pills,
  );
  page.observer?.disconnect();
  page.observer = new ResizeObserver(() => {
    drawEdges(svg, graph, view.edges, anchors, pills, {
      look: (edge) => look(screen, edge),
      pick: (edge) => pickEdge(screen, edge),
      label: (edge) => edgeLabel(screen, edge),
      focusKey: (edge) => pillKey(edgeKey(edge)),
    });
    focusPending(screen.root, true);
  });
  page.observer.observe(graph);
  return h("div", { class: "board", "data-scroll": "board" }, graph);
}

function ends(screen: Screen, edge: EdgeView): HTMLElement {
  const end = (id: string) => {
    const card = screen.cards.get(id);
    return h("span", { class: "end" }, card && icon(card.kind, true), card?.title ?? id);
  };
  return h("span", { class: "ends" }, end(edge.from), glyph(ArrowRight, "arrow"), end(edge.to));
}

function lineSummary(lines: EdgeLine[]): string {
  const files = new Set(lines.flatMap((line) => (line.source ? [line.source.split(":")[0]] : [])));
  const fromCode = lines.filter((line) => line.origin === "code").length;
  const total =
    files.size > 0
      ? `${linesLabel(lines.length)} in ${count(files.size, "file")}`
      : linesLabel(lines.length);
  const origin =
    fromCode === 0
      ? "declared in config"
      : fromCode === lines.length
        ? "found in code"
        : `${fromCode} found in code, ${lines.length - fromCode} declared in config`;
  return `${total} · ${origin}`;
}

function matches(line: EdgeLine, query: string): boolean {
  if (query === "") return true;
  return [line.who.name, line.verb, line.what.name, line.source ?? ""].some((text) =>
    text.toLowerCase().includes(query),
  );
}

function lineRow(line: EdgeLine): HTMLElement {
  return h(
    "li",
    { class: "eline" },
    h("span", { class: "who" }, icon(line.who.kind, true), h("b", {}, line.who.name)),
    h("span", { class: "verb" }, line.verb),
    h("span", { class: "what" }, icon(line.what.kind, true), line.what.name),
    line.source === undefined
      ? h("span", { class: "src none" }, line.origin === "config" ? "Config" : "No location")
      : h("span", { class: "src studio-path", title: line.source }, h("span", {}, line.source)),
  );
}

function edgeDetail(screen: Screen, edge: EdgeView): HTMLElement {
  const { choice } = screen;
  const query = choice.query.trim().toLowerCase();
  const found = edge.lines.filter((line) => matches(line, query));
  const shown = found.slice(0, choice.shown);
  const search =
    edge.lines.length > LINES_PAGE &&
    h("input", {
      class: "studio-input line-filter",
      type: "search",
      placeholder: `Filter ${linesLabel(edge.lines.length)}`,
      "aria-label": "Filter relations",
      "data-focus": "line-filter",
      value: choice.query,
    });
  if (search) {
    const apply = () => screen.choose({ query: search.value, shown: LINES_PAGE });
    search.addEventListener("input", (event) => {
      if (!(event as InputEvent).isComposing) apply();
    });
    search.addEventListener("compositionend", apply);
  }
  return h(
    "section",
    { class: "inspector", "aria-label": "Relations behind the line" },
    h(
      "header",
      { class: "ihead" },
      h("h2", {}, ends(screen, edge)),
      h("span", { class: "isum" }, lineSummary(edge.lines)),
      h("span", { class: "studio-spacer" }),
      search,
      onClick(
        h(
          "button",
          {
            class: "studio-button icon-button",
            type: "button",
            "aria-label": "Close",
            title: "Close",
            "data-focus": "close-line",
          },
          glyph(X, "x"),
        ),
        () => screen.choose({ edge: undefined }, [pillKey(edgeKey(edge)), `card:${edge.from}`]),
      ),
    ),
    h("ul", { class: "elines", "data-scroll": `lines:${edgeKey(edge)}` }, ...shown.map(lineRow)),
    found.length === 0 && h("p", { class: "empty" }, "No relation matches."),
    found.length > shown.length &&
      onClick(
        h(
          "button",
          { class: "studio-button more", type: "button", "data-focus": "more-lines" },
          `Show ${Math.min(LINES_PAGE, found.length - shown.length)} more of ${found.length - shown.length}`,
        ),
        () => screen.choose({ shown: choice.shown + LINES_PAGE }),
      ),
  );
}

/** Cards whose list of untraced lines is open, kept so a re-render does not fold it. */
const openUntraced = new Set<string>();

function untracedList(card: CardView): HTMLElement {
  const el = h(
    "details",
    { class: "untraced-list", "data-scroll": `untraced:${card.id}` },
    h(
      "summary",
      { "data-focus": `untraced:${card.id}` },
      `${card.untraced.length} ${card.untraced.length === 1 ? "line" : "lines"} not traced`,
    ),
    h(
      "p",
      {},
      "The analysis could not tell what these lines use, usually because a name is held in a variable.",
    ),
    h(
      "ul",
      {},
      ...card.untraced.map((line) =>
        h(
          "li",
          {},
          h("span", { class: "src" }, line.source),
          line.reason === "notAnalyzed"
            ? "Not analyzed"
            : `Reached from ${count(line.functions, "function")}`,
        ),
      ),
    ),
  ) as HTMLDetailsElement;
  el.open = openUntraced.has(card.id);
  el.addEventListener("toggle", () => {
    if (el.open) openUntraced.add(card.id);
    else openUntraced.delete(card.id);
  });
  return el;
}

function cardDetail(screen: Screen, card: CardView): HTMLElement {
  const links = screen.view.edges.filter((edge) => touches(edge, card.id));
  return h(
    "section",
    { class: "inspector", "aria-label": card.title },
    h(
      "header",
      { class: "ihead" },
      h("h2", {}, h("span", { class: "end" }, icon(card.kind, true), card.title)),
      h("span", { class: "isum" }, card.meta),
      h("span", { class: "studio-spacer" }),
      card.href !== undefined &&
        h(
          "a",
          { class: "studio-button", href: card.href, target: card.target },
          "Open in Data flow",
          card.target && glyph(ExternalLink, "ext"),
        ),
    ),
    card.untraced.length > 0 && untracedList(card),
    links.length === 0
      ? h("p", { class: "empty" }, "Nothing connects to it.")
      : h(
          "ul",
          { class: "links", "data-scroll": `links:${card.id}` },
          ...links.map((edge) =>
            h(
              "li",
              {},
              onClick(
                h(
                  "button",
                  { type: "button", class: "link-row", "data-focus": `link:${edgeKey(edge)}` },
                  ends(screen, edge),
                  h("span", { class: "isum" }, linesLabel(edge.lines.length)),
                ),
                () => pickEdge(screen, edge),
              ),
            ),
          ),
        ),
  );
}

function detail(screen: Screen): HTMLElement {
  const { choice, view } = screen;
  const edge = view.edges.find((candidate) => edgeKey(candidate) === choice.edge);
  if (edge) return edgeDetail(screen, edge);
  const card = choice.card === undefined ? undefined : screen.cards.get(choice.card);
  if (card) return cardDetail(screen, card);
  return h(
    "section",
    { class: "inspector hint" },
    h("p", {}, h("b", {}, "Click a card to keep only what it connects to")),
    h("p", {}, "Then click a line, or the number on it, to see the code behind it."),
  );
}

function focusKey(root: HTMLElement): string | undefined {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !root.contains(active)) return undefined;
  return active.closest("[data-focus]")?.getAttribute("data-focus") ?? undefined;
}

const escapes = new WeakSet<HTMLElement>();
const latestViews = new WeakMap<HTMLElement, { view: View; handlers: Handlers }>();

/**
 * Render the architecture overview. The header is built once per root and updated in place.
 * Choosing a card keeps only what it connects to; choosing a line lists the relations behind it.
 * @param root - Element the screen is rendered into
 * @param view - View derived by `buildView`
 * @param handlers - Callbacks for user interaction
 */
export function render(root: HTMLElement, view: View, handlers: Handlers): void {
  const page = pageOf(root, ARCHITECTURE_PAGE);
  const focused = focusKey(root);
  const active = document.activeElement;
  const selection =
    active instanceof HTMLInputElement && root.contains(active)
      ? ([active.selectionStart, active.selectionEnd] as const)
      : undefined;
  const refreshFocused = document.activeElement === page.refresh;
  const cards = new Map(
    view.columns.flatMap((column) => column.cards.map((card) => [card.id, card] as const)),
  );
  const previous = choices.get(root) ?? { shown: LINES_PAGE, query: "" };
  const choice: Choice = {
    ...previous,
    card: previous.card !== undefined && cards.has(previous.card) ? previous.card : undefined,
    edge: view.edges.some((edge) => edgeKey(edge) === previous.edge) ? previous.edge : undefined,
  };
  choices.set(root, choice);
  const screen: Screen = {
    view,
    choice,
    cards,
    root,
    choose: (next, focus) => {
      choices.set(root, { ...choice, ...next });
      if (focus) pendingFocus.set(root, focus);
      keepScroll(root, () => render(root, view, handlers));
    },
  };
  if (!escapes.has(root)) {
    escapes.add(root);
    root.ownerDocument.addEventListener("keydown", (event) => {
      const current = choices.get(root);
      if (event.key !== "Escape" || !current || (current.card ?? current.edge) === undefined)
        return;
      if (!root.querySelector(".view.arch")) return;
      choices.set(root, { ...current, card: undefined, edge: undefined });
      const from = current.edge?.split("\n")[0];
      pendingFocus.set(
        root,
        current.edge === undefined
          ? [`card:${current.card}`]
          : [pillKey(current.edge), ...(from === undefined ? [] : [`card:${from}`])],
      );
      const latest = latestViews.get(root);
      if (latest) keepScroll(root, () => render(root, latest.view, latest.handlers));
    });
  }
  latestViews.set(root, { view, handlers });
  resetPage(page, handlers);
  page.band.className = "band legend";
  page.band.replaceChildren(...legend(screen));
  page.body.className = "view arch";
  page.body.replaceChildren(diagram(screen, page), detail(screen));
  if (refreshFocused) page.refresh.focus({ preventScroll: true });
  else if (focused !== undefined) {
    const el = [...root.querySelectorAll<HTMLElement>("[data-focus]")].find(
      (candidate) => candidate.dataset.focus === focused,
    );
    el?.focus({ preventScroll: true });
    if (el instanceof HTMLInputElement && selection) el.setSelectionRange(...selection);
  }
  focusPending(root, false);
}
