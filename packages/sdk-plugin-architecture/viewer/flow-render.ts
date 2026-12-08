import { ArrowRight, ChevronRight, ExternalLink, TriangleAlert } from "lucide-static";
import { h, icon, onClick, type Child } from "./dom";
import {
  flowHash,
  usageSummary,
  type FlowEffect,
  type FlowHash,
  type FlowItem,
  type FlowUse,
  type FlowView,
  type UseRelation,
} from "./flow-model";
import { pageOf, resetPage, type Handlers, type PageSpec } from "./page";

export const DATA_FLOW_PAGE: PageSpec = {
  title: "Data flow",
  band: "Tables shown",
};

export interface FlowHandlers extends Handlers {
  /** Make `hash` the screen's state; called with the whole new state. */
  navigate(hash: FlowHash): void;
}

function glyph(svg: string, className: string): HTMLElement {
  const el = h("span", { class: className, "aria-hidden": "true" });
  el.innerHTML = svg.trim();
  return el;
}

const RELATION_TITLE: Record<UseRelation, string> = {
  write: "Written by",
  read: "Read by",
  userProfile: "User profile of",
};

function currentState(view: FlowView, state: FlowHash): FlowHash {
  const table = view.selected?.key;
  return { ...state, ...(table !== undefined && { table }) };
}

function filter(view: FlowView, state: FlowHash, handlers: FlowHandlers): HTMLElement {
  const option = (label: string, n: number, showAll: boolean) =>
    onClick(
      h(
        "button",
        {
          type: "button",
          "aria-pressed": String(view.showAll === showAll),
          "data-focus": `filter:${showAll}`,
        },
        `${label} `,
        h("b", {}, String(n)),
      ),
      () => handlers.navigate({ ...currentState(view, state), showAll }),
    );
  return h(
    "div",
    { class: "studio-segmented", role: "group", "aria-label": "Tables to list" },
    option("Used by code", view.counts.used, false),
    option("All", view.counts.all, true),
  );
}

const TABLE_FILTER_FROM = 12;
let tableFilter = "";

function tableList(view: FlowView, state: FlowHash): HTMLElement {
  const namespaces = new Set(view.tables.map((row) => row.namespace));
  const items: Child[] = [];
  let namespace: string | undefined;
  for (const row of view.tables) {
    if (namespaces.size > 1 && row.namespace !== namespace) {
      namespace = row.namespace;
      items.push(h("li", { class: "ns cap" }, namespace));
    }
    items.push(
      h(
        "li",
        {},
        h(
          "a",
          {
            class: "trow",
            href: flowHash({ ...state, table: row.key }),
            "aria-current": row.selected ? "true" : undefined,
            "data-focus": `table:${row.key}`,
          },
          icon("tailordbType", true),
          h(
            "span",
            { class: "tbody" },
            h("span", { class: "tname" }, row.name),
            h("span", { class: "tsum" }, usageSummary(row)),
          ),
        ),
      ),
    );
  }
  const list = h("ul", {}, ...items);
  const search = h("input", {
    class: "studio-input table-filter",
    type: "search",
    placeholder: `Filter ${view.tables.length} tables`,
    "aria-label": "Filter tables",
    "data-focus": "table-filter",
    value: tableFilter,
  });
  const apply = () => {
    tableFilter = search.value;
    const query = tableFilter.trim().toLowerCase();
    for (const li of list.children) {
      const name = li.querySelector(".tname")?.textContent?.toLowerCase();
      if (name !== undefined) (li as HTMLElement).hidden = !name.includes(query);
    }
  };
  search.addEventListener("input", apply);
  apply();
  return h(
    "nav",
    { class: "tables", "aria-label": "Tables" },
    view.tables.length > TABLE_FILTER_FROM && search,
    list,
  );
}

/** Documents that already close the untraced panel on a click outside or Esc. */
const closesUntraced = new WeakSet<Document>();

/**
 * Listen once per document, and find the panel when an event comes, so a re-render that replaces
 * the panel leaves no listener behind on the old one.
 * @param doc - Document the panel is in
 */
function closeUntracedOnOutside(doc: Document): void {
  if (closesUntraced.has(doc)) return;
  closesUntraced.add(doc);
  const openPanel = () => doc.querySelector<HTMLDetailsElement>("details.untraced-lines[open]");
  doc.addEventListener("pointerdown", (event) => {
    const el = openPanel();
    if (el && event.target instanceof Node && !el.contains(event.target)) el.open = false;
  });
  doc.addEventListener("keydown", (event) => {
    const el = openPanel();
    if (!el || event.key !== "Escape") return;
    el.open = false;
    el.querySelector("summary")?.focus();
  });
}

/**
 * The lines the analysis could not follow, as a toggle that opens a panel over the page, so
 * opening it does not push the page down. A click outside or Esc closes it.
 */
function untracedLines(view: FlowView): HTMLElement[] {
  const lines = view.untraced;
  if (lines.length === 0) return [];
  const el = h(
    "details",
    { class: "untraced-lines" },
    h(
      "summary",
      { "data-focus": "untraced" },
      `${lines.length} ${lines.length === 1 ? "line" : "lines"} not traced`,
    ),
    h(
      "div",
      { class: "untraced-panel" },
      h(
        "p",
        {},
        "The analysis could not tell what these lines use, usually because a table name is held in a variable. Reads and writes on them are not listed.",
      ),
      h(
        "ul",
        {},
        ...lines.map((line) =>
          h(
            "li",
            {},
            h("span", { class: "src" }, line.source),
            line.reason === "notAnalyzed"
              ? "Not analyzed"
              : `Reached from ${line.functions === 1 ? "1 function" : `${line.functions} functions`}`,
          ),
        ),
      ),
    ),
  );
  closeUntracedOnOutside(el.ownerDocument);
  return [el];
}

function who(item: FlowItem): HTMLElement {
  return h(
    "div",
    { class: "who" },
    icon(item.kind, true),
    h(
      "span",
      { class: "who-text" },
      h("span", { class: "who-name" }, item.name),
      h("span", { class: "who-kind" }, item.label),
    ),
  );
}

function path(where: string): HTMLElement {
  return h("span", { class: "src", title: where }, h("span", {}, where));
}

function source(item: FlowItem): HTMLElement | false {
  return item.source !== undefined && path(item.source);
}

function helperName(source: string): string {
  const file = source.split(":")[0] ?? source;
  return (file.split("/").at(-1) ?? file).replace(/\.[cm]?[jt]sx?$/, "");
}

/** Shared helpers whose callers are shown, kept so a re-render does not fold them again. */
const openShared = new Set<string>();

function sharedUse(use: FlowUse): HTMLElement {
  const where = use.source ?? "";
  const key = `${use.relation}:${where}`;
  const details = h(
    "details",
    { class: "shared", open: openShared.has(key) ? "" : undefined },
    h(
      "summary",
      {},
      glyph(ChevronRight, "chev"),
      h("span", { class: "who-name" }, helperName(where)),
      h("span", { class: "who-kind" }, `called from ${use.items.length} functions`),
      path(where),
    ),
    h(
      "ul",
      { class: "callers" },
      ...use.items.map((item) =>
        h("li", { title: item.source ?? item.label }, icon(item.kind, true), item.name),
      ),
    ),
  );
  details.addEventListener("toggle", () => {
    if (details.open) openShared.add(key);
    else openShared.delete(key);
  });
  return h("li", { class: "row use" }, details);
}

function useRow(use: FlowUse): HTMLElement {
  const [only] = use.items;
  if (use.items.length > 1 || !only) return sharedUse(use);
  return h("li", { class: "row use" }, who(only), source(only));
}

function useSection(title: string, uses: FlowUse[]): HTMLElement | false {
  if (uses.length === 0) return false;
  return section(title, uses.length, h("ul", { class: "rows" }, ...uses.map(useRow)));
}

function effectRow(effect: FlowEffect, state: FlowHash): HTMLElement {
  const steps = effect.item.next;
  return h(
    "li",
    { class: "row effect" },
    h(
      "span",
      { class: "events" },
      ...(effect.events.length > 0 ? effect.events : ["any change"]).map((event) =>
        h("span", { class: "event" }, event),
      ),
    ),
    glyph(ArrowRight, "arrow"),
    h("div", { class: "runs" }, who(effect.item), source(effect.item)),
    glyph(ArrowRight, steps.length > 0 ? "arrow" : "arrow none"),
    h(
      "ul",
      { class: "then" },
      ...(steps.length === 0
        ? [h("li", { class: "nothing" }, "No further writes found")]
        : steps.map((step) =>
            h(
              "li",
              {},
              h("span", { class: "verb" }, step.verb),
              icon(step.kind, true),
              step.table === undefined
                ? h("b", {}, step.name)
                : h(
                    "a",
                    { href: flowHash({ showAll: state.showAll, table: step.table }) },
                    step.name,
                  ),
            ),
          )),
    ),
  );
}

function sentenceList(words: string[]): string {
  return words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} or ${words.at(-1)}`;
}

function section(title: string, count: number, ...children: Child[]): HTMLElement {
  return h(
    "section",
    { class: "block" },
    h(
      "h3",
      { class: "block-title" },
      title,
      count > 0 && h("span", { class: "count" }, String(count)),
    ),
    ...children,
  );
}

function detail(view: FlowView, state: FlowHash): HTMLElement {
  const table = view.selected;
  if (!table) return h("div", {});
  return h(
    "article",
    { class: "detail", "aria-label": table.name },
    h(
      "header",
      { class: "dhead" },
      icon("tailordbType"),
      h(
        "div",
        { class: "dtitle" },
        h("h2", {}, table.name),
        h("span", { class: "dns" }, `TailorDB · ${table.namespace}`),
      ),
      table.erdHref !== undefined &&
        h(
          "a",
          { class: "studio-button erd", href: table.erdHref, target: "_top" },
          "Open in ERD",
          glyph(ExternalLink, "ext"),
        ),
    ),
    table.uses.length === 0 && h("p", { class: "empty" }, "No function reads or writes it."),
    ...(["write", "read", "userProfile"] as const).map((relation) =>
      useSection(
        RELATION_TITLE[relation],
        table.uses.filter((use) => use.relation === relation),
      ),
    ),
    section(
      `When ${table.name} changes`,
      table.effects.length,
      table.effects.length === 0
        ? h("p", { class: "empty" }, "No executor runs when it changes.")
        : h("ul", { class: "rows" }, ...table.effects.map((effect) => effectRow(effect, state))),
      table.clientWrites !== undefined &&
        h(
          "p",
          { class: "gql" },
          glyph(TriangleAlert, "warn"),
          `GraphQL clients can ${sentenceList(table.clientWrites)} ${table.name} directly${
            table.effects.length > 0 ? ", which runs these executors too" : ""
          }.`,
        ),
    ),
  );
}

function emptyList(view: FlowView, state: FlowHash, handlers: FlowHandlers): HTMLElement {
  if (view.counts.all === 0) {
    return h(
      "div",
      { class: "status" },
      h("p", {}, view.scope ? "None of its tables are used." : "This application has no tables."),
    );
  }
  return h(
    "div",
    { class: "status" },
    h("p", {}, "No table is read, written or watched by code."),
    onClick(h("button", { class: "studio-button", type: "button" }, "Show all tables"), () =>
      handlers.navigate({ ...state, showAll: true }),
    ),
  );
}

function focusKey(root: HTMLElement): string | undefined {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !root.contains(active)) return undefined;
  return active.closest("[data-focus]")?.getAttribute("data-focus") ?? undefined;
}

/**
 * Render the Data flow screen. The header is built once per root and updated in place.
 * @param root - Element the screen is rendered into
 * @param view - View derived by `buildFlowView`
 * @param state - The state the view was built from, for links and the filter
 * @param handlers - Callbacks for user interaction
 */
export function renderFlow(
  root: HTMLElement,
  view: FlowView,
  state: FlowHash,
  handlers: FlowHandlers,
): void {
  const page = pageOf(root, DATA_FLOW_PAGE);
  const current = currentState(view, state);
  const focused = focusKey(root);
  const refreshFocused = document.activeElement === page.refresh;
  resetPage(page, handlers);
  page.tools.replaceChildren(filter(view, state, handlers));
  page.band.className = "band scope";
  page.band.replaceChildren(
    ...(view.scope
      ? [
          h("span", {}, view.scope.label),
          onClick(
            h(
              "button",
              { class: "studio-button", type: "button", "data-focus": "scope" },
              "Show every table",
            ),
            () => handlers.navigate({ ...current, scope: undefined }),
          ),
        ]
      : []),
    ...untracedLines(view),
  );
  page.body.replaceChildren(
    view.tables.length === 0
      ? emptyList(view, state, handlers)
      : h("div", { class: "flow-page" }, tableList(view, state), detail(view, current)),
  );
  if (refreshFocused) page.refresh.focus({ preventScroll: true });
  else if (focused !== undefined) {
    [...root.querySelectorAll<HTMLElement>("[data-focus]")]
      .find((el) => el.dataset.focus === focused)
      ?.focus({ preventScroll: true });
  }
}
