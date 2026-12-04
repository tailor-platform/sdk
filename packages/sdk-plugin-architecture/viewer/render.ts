import { classes, h, icon, lineSample, mark, onClick, flag, type Child } from "./dom";
import { drawEdges, edgeLayer, type CardAnchor } from "./edges";
import { KIND_STYLE } from "./icons";
import { kindLabel } from "./panel";
import type { CardKind, CardView, Family, PanelItem, PanelView, RowView, View } from "./model";

export interface Handlers {
  select(id: string | undefined): void;
  toggleExpand(cardId: string): void;
  toggleFamily(family: Family): void;
  search(query: string): void;
  /** Re-analyze the project. Omitted when the graph is embedded in the page, which hides `Refresh`. */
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
  app: HTMLElement;
  find: HTMLElement;
  input: HTMLInputElement;
  results: HTMLUListElement;
  filters: HTMLElement;
  refresh: HTMLButtonElement;
  split: HTMLElement;
  handlers?: Handlers;
  firstResult?: string;
  observer?: ResizeObserver;
}

const SEARCH_LABEL = "Find a resource, type or function";

const shells = new WeakMap<HTMLElement, Shell>();

function legend(): HTMLElement {
  const kinds = Object.keys(KIND_STYLE) as CardKind[];
  return h(
    "footer",
    { class: "legend", "aria-label": "Legend" },
    ...kinds.map((kind) => h("span", {}, icon(kind, true), KIND_STYLE[kind].label)),
    h("span", {}, lineSample(false), "Declared in config"),
    h("span", {}, lineSample(true), "Found in code"),
    h("span", {}, "Arrows point from the user to what it uses"),
    h("span", {}, mark("R"), "reads"),
    h("span", {}, mark("W"), "writes"),
  );
}

function showResults(shell: Shell, show: boolean): void {
  shell.results.hidden = !show || shell.results.childElementCount === 0;
  shell.input.setAttribute("aria-expanded", String(!shell.results.hidden));
}

function choose(shell: Shell, id: string): void {
  shell.input.value = "";
  shell.handlers?.search("");
  shell.handlers?.select(id);
}

function clearSearch(shell: Shell): void {
  shell.input.value = "";
  shell.handlers?.search("");
}

function moveFocus(shell: Shell, step: number): void {
  const buttons = [...shell.results.querySelectorAll("button")];
  const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
  const next = buttons[index + step];
  if (next) next.focus();
  else if (index + step < 0) shell.input.focus();
}

function shellOf(root: HTMLElement): Shell {
  const existing = shells.get(root);
  if (existing) return existing;

  const input = h("input", {
    type: "search",
    name: "q",
    placeholder: SEARCH_LABEL,
    "aria-label": SEARCH_LABEL,
    "aria-controls": "search-results",
    "aria-expanded": "false",
    autocomplete: "off",
    spellcheck: "false",
  });
  const results = h("ul", { class: "results", id: "search-results", hidden: "" });
  const find = h("div", { class: "find", role: "search" }, input, results);
  const shell: Shell = {
    app: h("h1", { class: "app" }),
    find,
    input,
    results,
    filters: h("div", { class: "filters", role: "group", "aria-label": "Lines" }),
    refresh: h("button", { class: "refresh", type: "button", hidden: "" }, "Refresh"),
    split: h("div", { class: "split" }),
  };

  input.addEventListener("input", () => shell.handlers?.search(input.value));
  input.addEventListener("focus", () => showResults(shell, true));
  results.addEventListener("mousedown", (event) => event.preventDefault());
  find.addEventListener("focusout", (event) => {
    if (!(event.relatedTarget instanceof Node && find.contains(event.relatedTarget))) {
      showResults(shell, false);
    }
  });
  find.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      clearSearch(shell);
      input.focus();
    } else if (event.key === "Enter" && event.target === input && shell.firstResult) {
      event.preventDefault();
      choose(shell, shell.firstResult);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      moveFocus(shell, event.key === "ArrowDown" ? 1 : -1);
    }
  });
  shell.refresh.addEventListener("click", () => {
    shell.refresh.disabled = true;
    shell.refresh.textContent = "Refreshing…";
    shell.handlers?.refresh?.();
  });

  root.replaceChildren(
    h(
      "div",
      { class: "shell" },
      h(
        "header",
        { class: "ctx" },
        h(
          "div",
          { class: "who" },
          shell.app,
          h(
            "span",
            { class: "src" },
            h("span", { class: "badge" }, "Local definition"),
            h("span", {}, "from ", h("code", {}, "tailor.config.ts")),
            h("span", {}, "Not the deployed state"),
          ),
        ),
        find,
        shell.filters,
        shell.refresh,
      ),
      shell.split,
      legend(),
    ),
  );
  shells.set(root, shell);
  return shell;
}

function updateContext(shell: Shell, view: View | undefined): void {
  if (view) shell.app.textContent = view.app;
  shell.app.hidden = shell.app.textContent === "";
  shell.input.disabled = view === undefined;
  shell.firstResult = view?.results[0]?.id;
  shell.results.replaceChildren(
    ...(view?.results ?? []).map((result) =>
      h(
        "li",
        {},
        onClick(
          h(
            "button",
            { type: "button" },
            icon(result.kind, true),
            h("span", { class: "name" }, result.label),
            h("span", { class: "tag" }, kindLabel(result.kind)),
          ),
          () => choose(shell, result.id),
        ),
      ),
    ),
  );
  showResults(shell, shell.find.contains(document.activeElement));
  shell.filters.replaceChildren(
    ...(view
      ? [
          h("span", { class: "cap" }, "Lines"),
          ...view.families.map((family) =>
            onClick(
              h(
                "button",
                {
                  class: "pill",
                  type: "button",
                  "aria-pressed": String(!family.hidden),
                  "data-focus": `family:${family.id}`,
                },
                `${family.label} `,
                h("b", {}, String(family.count)),
              ),
              () => shell.handlers?.toggleFamily(family.id),
            ),
          ),
        ]
      : []),
  );
  shell.refresh.hidden = shell.handlers?.refresh === undefined;
  shell.refresh.disabled = false;
  shell.refresh.textContent = "Refresh";
}

function rowElement(card: CardView, row: RowView, handlers: Handlers): HTMLElement {
  const children: Child[] = [
    h("span", {}, row.label, row.flagged && " ", row.flagged && flag()),
    row.mark ? mark(row.mark) : row.summary !== undefined && h("small", {}, row.summary),
  ];
  const cls = classes("row", row.selected && "sel", row.dimmed && "off");
  if (!row.selectable) return h("div", { class: cls }, ...children);
  return onClick(
    h(
      "button",
      {
        class: cls,
        type: "button",
        "aria-pressed": String(row.selected),
        "data-focus": `row:${JSON.stringify([card.id, row.id])}`,
      },
      ...children,
    ),
    () => handlers.select(row.selected ? undefined : row.id),
  );
}

function cardElement(
  card: CardView,
  column: number,
  handlers: Handlers,
): [HTMLElement, CardAnchor] {
  const head = onClick(
    h(
      "button",
      {
        class: "nsel",
        type: "button",
        "aria-pressed": String(card.selected),
        "data-focus": `card:${card.id}`,
      },
      icon(card.kind),
      h(
        "span",
        { class: "ntext" },
        h("span", { class: "kind" }, KIND_STYLE[card.kind].label, card.flagged && flag()),
        h("span", { class: "name" }, card.title),
        (card.fact !== undefined || card.related !== undefined) &&
          h(
            "span",
            { class: "fact" },
            card.fact ?? "",
            card.fact !== undefined && card.related !== undefined && h("br"),
            card.related !== undefined && h("b", {}, `${card.related} related`),
          ),
      ),
    ),
    () => handlers.select(card.selected ? undefined : card.id),
  );
  const rows = new Map<string, HTMLElement>();
  const items = card.rows.map((row) => {
    const el = rowElement(card, row, handlers);
    rows.set(row.id, el);
    return h("li", {}, el);
  });
  if (card.more) {
    const total = card.rows.length + card.more.hidden;
    items.push(
      h(
        "li",
        {},
        onClick(
          h(
            "button",
            {
              class: "row more",
              type: "button",
              "aria-expanded": String(card.more.expanded),
              "data-focus": `more:${card.id}`,
            },
            h("span", {}, card.more.expanded ? "Show fewer" : `Show all ${total}`),
          ),
          () => handlers.toggleExpand(card.id),
        ),
      ),
    );
  }
  const box = h(
    "div",
    { class: classes("node", card.selected && "sel", card.dimmed && "off") },
    head,
    items.length > 0 && h("ul", { class: "rows" }, ...items),
  );
  return [box, { column, box, head, rows }];
}

function diagram(view: View, handlers: Handlers, shell: Shell): HTMLElement {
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
          const [box, anchor] = cardElement(card, index, handlers);
          anchors.set(card.id, anchor);
          return box;
        }),
      ),
    ),
  );
  shell.observer?.disconnect();
  shell.observer = new ResizeObserver(() => drawEdges(svg, graph, view.edges, anchors));
  shell.observer.observe(graph);
  return h("div", { class: "view" }, h("div", { class: "scroll" }, graph));
}

function panelItem(item: PanelItem, section: string, handlers: Handlers): HTMLElement {
  const content: Child[] = [
    h("span", { class: "name" }, item.label),
    item.note !== undefined && h("span", { class: "tag" }, item.note),
    item.mark && mark(item.mark),
  ];
  const { id } = item;
  if (id === undefined) return h("div", { class: "item" }, ...content);
  return onClick(
    h(
      "button",
      { class: "item", type: "button", "data-focus": `item:${section}:${id}` },
      ...content,
    ),
    () => handlers.select(id),
  );
}

function panel(view: PanelView, handlers: Handlers): HTMLElement {
  const overview = view.kind === undefined;
  const pairs = view.attributes.map(([label, value]) => [h("dt", {}, label), h("dd", {}, value)]);
  return h(
    "aside",
    { class: "panel", "aria-labelledby": "panel-title" },
    h(
      "div",
      { class: "ident" },
      h("div", { class: "crumb" }, view.kind !== undefined && icon(view.kind, true), view.crumb),
      h("h2", { id: "panel-title", tabindex: "-1" }, view.title),
      view.path !== undefined && h("div", { class: "path" }, view.path),
      overview &&
        h(
          "p",
          { class: "hint" },
          "Select anything in the diagram to see what uses it and what it uses.",
        ),
    ),
    pairs.length > 0 &&
      h(
        "dl",
        { class: overview ? "stats" : "attrs" },
        ...(overview ? pairs.map((pair) => h("div", {}, ...pair)) : pairs.flat()),
      ),
    ...view.sections.map((section) =>
      h(
        "section",
        {},
        h("h3", { class: "cap" }, section.title),
        section.items.length > 0
          ? h(
              "ul",
              { class: "list" },
              ...section.items.map((item) => h("li", {}, panelItem(item, section.title, handlers))),
            )
          : h("p", { class: "hint" }, section.empty ?? ""),
      ),
    ),
    ...view.notices.map((notice) =>
      h(
        "div",
        { class: `notice ${notice.tone}` },
        h("b", {}, notice.title),
        notice.body !== "" && h("span", {}, notice.body),
      ),
    ),
    ...view.links.map((link) =>
      h("a", { class: "link", href: link.href, target: "_top" }, link.label),
    ),
  );
}

function focusedKey(root: HTMLElement): { key?: string; inside: boolean } {
  const active = document.activeElement;
  const inside = active instanceof HTMLElement && active !== document.body && root.contains(active);
  return { key: active?.closest("[data-focus]")?.getAttribute("data-focus") ?? undefined, inside };
}

function restoreFocus(root: HTMLElement, before: { key?: string; inside: boolean }): void {
  if (!before.inside || root.contains(document.activeElement)) return;
  const target =
    [...root.querySelectorAll<HTMLElement>("[data-focus]")].find(
      (el) => el.dataset.focus === before.key,
    ) ?? root.querySelector<HTMLElement>("#panel-title");
  target?.focus({ preventScroll: true });
}

/**
 * Render the architecture screen. The context bar is built once per root and
 * updated in place, so the search input keeps its focus and caret.
 * @param root - Element the screen is rendered into
 * @param view - View derived by `buildView`
 * @param handlers - Callbacks for user interaction
 */
export function render(root: HTMLElement, view: View, handlers: Handlers): void {
  const shell = shellOf(root);
  const before = focusedKey(root);
  shell.handlers = handlers;
  updateContext(shell, view);
  shell.split.classList.remove("status-only");
  shell.split.replaceChildren(diagram(view, handlers, shell), panel(view.panel, handlers));
  restoreFocus(root, before);
}

function retryButton(retry: () => void): HTMLButtonElement {
  const button = h("button", { class: "refresh", type: "button" }, "Retry");
  return onClick(button, () => {
    button.disabled = true;
    button.textContent = "Retrying…";
    retry();
  });
}

/**
 * Render the loading or error state: the context bar and legend, with a message in place of the diagram.
 * @param root - Element the screen is rendered into
 * @param status - Loading, or an error with its (possibly multi-line) message and a way to retry
 */
export function renderStatus(root: HTMLElement, status: Status): void {
  const shell = shellOf(root);
  updateContext(shell, undefined);
  shell.observer?.disconnect();
  shell.split.classList.add("status-only");
  shell.split.replaceChildren(
    h(
      "div",
      { class: "view" },
      status.kind === "loading"
        ? h("div", { class: "status", role: "status" }, h("p", {}, "Analyzing the project…"))
        : h(
            "div",
            { class: "status", role: "alert" },
            h("h2", {}, "Could not analyze the project"),
            h("pre", {}, status.message),
            status.retry && retryButton(status.retry),
          ),
    ),
  );
}
