import { ExternalLink } from "lucide-static";
import { wordsOf, type Diagram, type DiagramLimit } from "./diagram-model";
import { flowDiagram } from "./diagram-render";
import { breakable, closeOnOutside, h, onClick, type Child } from "./dom";
import {
  flowHash,
  navigatedSince,
  usageSummary,
  type FunctionsView,
  type FlowHash,
  type FlowView,
  type ListPosition,
} from "./flow-model";
import { styleOf } from "./icons";
import { pageOf, resetPage, type Handlers, type Page, type PageSpec } from "./page";
import type { NodeKind } from "@tailor-platform/sdk/cli";

export const DATA_FLOW_PAGE: PageSpec = {
  title: "Data flow",
  band: "Tables shown",
};

type BuildDiagram = (
  table: string,
  leftOut: Set<string>,
  expanded: DiagramLimit["expanded"],
) => Diagram;

export interface FlowHandlers extends Handlers {
  /** Make `hash` the screen's state; called with the whole new state. */
  navigate(hash: FlowHash): void;
}

function glyph(svg: string, className: string): HTMLElement {
  const el = h("span", { class: className, "aria-hidden": "true" });
  el.innerHTML = svg.trim();
  return el;
}

function currentState(view: FlowView, state: FlowHash): FlowHash {
  const table = view.selected?.key;
  return { ...state, showAll: view.showAll, ...(table !== undefined && { table }) };
}

function usedOnly(view: FlowView, state: FlowHash, handlers: FlowHandlers): HTMLElement {
  const box = h("input", { type: "checkbox", "data-focus": "used-only" });
  box.checked = !view.showAll;
  box.addEventListener("change", () => {
    const { table, ...rest } = currentState(view, state);
    const keepTable = !box.checked || view.selected?.used === true;
    handlers.navigate({
      ...rest,
      showAll: !box.checked,
      ...(keepTable && table !== undefined && { table }),
    });
  });
  return h(
    "label",
    { class: "used-only" },
    box,
    h("span", {}, "Used by code only"),
    h("b", {}, `${view.counts.used} of ${view.counts.all}`),
  );
}

const LIST_WIDTH_KEY = "tailor-studio:data-flow:list-width";
const LIST_WIDTH = { min: 200, max: 560, initial: 240, step: 16 };

function clampWidth(width: number): number {
  return Math.round(Math.min(LIST_WIDTH.max, Math.max(LIST_WIDTH.min, width)));
}

function storedWidth(): number {
  try {
    const width = Number(localStorage.getItem(LIST_WIDTH_KEY));
    return width > 0 ? clampWidth(width) : LIST_WIDTH.initial;
  } catch {
    return LIST_WIDTH.initial;
  }
}

function storeWidth(width: number): void {
  try {
    localStorage.setItem(LIST_WIDTH_KEY, String(width));
  } catch {
    // The width then lasts until the page is reloaded.
  }
}

/**
 * Lay out the list and the detail side by side, with a handle between them that drags, or
 * moves with the arrow keys, to change the list's width. The width is kept for the next visit.
 * The width is set on `shell`, whose grid also puts the page header above the list.
 */
function flowPage(shell: HTMLElement, list: HTMLElement, detail: HTMLElement): HTMLElement {
  const page = h("div", { class: "flow-page" });
  const handle = h("div", {
    class: "resizer",
    role: "separator",
    tabindex: "0",
    "aria-orientation": "vertical",
    "aria-label": "Resize the list",
    "aria-valuemin": String(LIST_WIDTH.min),
    "aria-valuemax": String(LIST_WIDTH.max),
    title: "Drag to resize, double-click to reset",
    "data-focus": "resizer",
  });
  const set = (width: number, keep: boolean) => {
    const next = clampWidth(width);
    shell.style.setProperty("--list-width", `${next}px`);
    handle.setAttribute("aria-valuenow", String(next));
    if (keep) storeWidth(next);
  };
  set(storedWidth(), false);
  handle.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    handle.setPointerCapture(event.pointerId);
    const startX = event.clientX;
    const startWidth = list.getBoundingClientRect().width;
    shell.classList.add("resizing");
    const move = (e: PointerEvent) => set(startWidth + e.clientX - startX, false);
    const up = (e: PointerEvent) => {
      set(startWidth + e.clientX - startX, true);
      shell.classList.remove("resizing");
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
      handle.removeEventListener("pointercancel", up);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
    handle.addEventListener("pointercancel", up);
  });
  handle.addEventListener("dblclick", () => set(LIST_WIDTH.initial, true));
  handle.addEventListener("keydown", (event) => {
    const width = Number(handle.getAttribute("aria-valuenow"));
    const next =
      event.key === "ArrowLeft"
        ? width - LIST_WIDTH.step
        : event.key === "ArrowRight"
          ? width + LIST_WIDTH.step
          : event.key === "Home"
            ? LIST_WIDTH.min
            : event.key === "End"
              ? LIST_WIDTH.max
              : undefined;
    if (next === undefined) return;
    event.preventDefault();
    set(next, true);
  });
  page.append(list, handle, detail);
  return page;
}

/** Scroll the list, and only the list, so its current row shows, once the page has settled. */
function revealCurrent(root: HTMLElement): void {
  requestAnimationFrame(() => {
    const list = root.querySelector<HTMLElement>(".tables > ul");
    const row = list?.querySelector<HTMLElement>('[aria-current="true"]');
    if (!list || !row) return;
    const top = row.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop;
    if (top < list.scrollTop) list.scrollTop = top - 8;
    else if (top + row.offsetHeight > list.scrollTop + list.clientHeight) {
      list.scrollTop = top + row.offsetHeight - list.clientHeight + 8;
    }
  });
}

/** Where the list on screen was last time. */
const shownPosition = new Map<string, ListPosition>();

/**
 * Filter a list, but clear a saved filter that would hide a row the reader just navigated to.
 * @param name - Which list this is
 * @param list - The list
 * @param search - Its filter input
 * @param scope - The overview card the list is narrowed to
 * @param save - Keeps the filter for the next render
 */
function filterList(
  name: string,
  list: HTMLElement,
  search: HTMLInputElement,
  scope: string | undefined,
  save: (query: string) => void,
): void {
  const apply = () => {
    save(search.value);
    hideUnmatched(list, search.value.trim().toLowerCase());
  };
  search.addEventListener("input", apply);
  apply();
  const current = list.querySelector<HTMLElement>('[aria-current="true"]');
  const position = { row: current?.dataset.focus, scope };
  const navigated = navigatedSince(shownPosition.get(name), position);
  for (const other of shownPosition.keys()) if (other !== name) shownPosition.delete(other);
  shownPosition.set(name, position);
  if (navigated && current?.closest("li")?.hidden) {
    search.value = "";
    apply();
  }
}

/** Hide the rows whose name does not contain `query`, and the group titles left with none. */
function hideUnmatched(list: HTMLElement, query: string): void {
  let title: HTMLElement | undefined;
  let shown = false;
  const closeGroup = () => {
    if (title) title.hidden = !shown;
  };
  for (const li of list.children) {
    if (!(li instanceof HTMLElement)) continue;
    if (li.classList.contains("ns")) {
      closeGroup();
      title = li;
      shown = false;
      continue;
    }
    const name = li.querySelector(".tname")?.textContent?.toLowerCase() ?? "";
    li.hidden = !name.includes(query);
    shown ||= !li.hidden;
  }
  closeGroup();
}

/** A name in the list, all of it, going on to the next line between words. */
function listName(name: string): HTMLElement {
  return h("span", { class: "tname" }, ...breakable(wordsOf(name)));
}

let tableFilter = "";

function tableList(view: FlowView, state: FlowHash, handlers: FlowHandlers): HTMLElement {
  const namespaces = new Set(view.tables.map((row) => row.namespace));
  const items: Child[] = [];
  let namespace: string | undefined;
  for (const row of view.tables) {
    if (namespaces.size > 1 && row.namespace !== namespace) {
      namespace = row.namespace;
      items.push(h("li", { class: "ns studio-label" }, namespace));
    }
    items.push(
      h(
        "li",
        {},
        h(
          "a",
          {
            class: "trow",
            href: flowHash({ ...currentState(view, state), table: row.key, open: undefined }),
            "aria-current": row.selected ? "true" : undefined,
            "data-focus": `table:${row.key}`,
          },
          h(
            "span",
            { class: "tbody" },
            listName(row.name),
            h("span", { class: "tsum" }, usageSummary(row)),
          ),
        ),
      ),
    );
  }
  if (items.length === 0) {
    items.push(
      h("li", { class: "list-empty" }, "Code reads, writes or watches none of these tables."),
    );
  }
  const list = h("ul", { "data-scroll": "list:tables" }, ...items);
  const search = h("input", {
    class: "studio-input table-filter",
    type: "search",
    placeholder: `Filter ${view.tables.length} tables`,
    "aria-label": "Filter tables",
    "data-focus": "table-filter",
    value: tableFilter,
  });
  filterList("tables", list, search, view.scope?.key, (query) => (tableFilter = query));
  return h(
    "nav",
    { class: "tables", "aria-label": "Tables" },
    modeSwitch(false, currentState(view, state), handlers),
    search,
    usedOnly(view, state, handlers),
    list,
  );
}

/**
 * The lines the analysis could not follow, as a toggle that opens a panel over the page, so
 * opening it does not push the page down. A click outside or Esc closes it.
 */
function untracedLines(view: Pick<FlowView, "untraced">): HTMLElement[] {
  const lines = view.untraced;
  if (lines.length === 0) return [];
  const el = h(
    "details",
    { class: "popover-details untraced-lines" },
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
  closeOnOutside(el.ownerDocument);
  return [el];
}

function kindTag(kind: NodeKind, label: string): HTMLElement {
  const { icon: svg, colorVar } = styleOf(kind);
  const tag = h("span", { class: "studio-kind" }, glyph(svg, "tag-icon"), label);
  tag.style.setProperty("--tc", `var(${colorVar})`);
  return tag;
}

/** CRUD with the letters of the enabled GraphQL operations lit, as the diagram shows code only. */
function graphqlTag(operations: { operation: string; allowed: boolean }[]): HTMLElement {
  const allowed = operations.filter((o) => o.allowed).map((o) => o.operation);
  const label = `GraphQL operations enabled: ${allowed.length > 0 ? allowed.join(", ") : "none"}`;
  return h(
    "span",
    { class: "studio-pill gql", role: "img", "aria-label": label, title: label },
    "GraphQL",
    ...operations.map((o) =>
      h("span", { class: o.allowed ? "gql-on" : "gql-off" }, o.operation.charAt(0).toUpperCase()),
    ),
  );
}

/** The pane of one table or function: its name, over the diagram that fills the rest. */
function detailPane(
  name: string,
  key: string,
  header: HTMLElement,
  diagram: HTMLElement | false,
  none: string,
): HTMLElement {
  return h(
    "article",
    { class: "detail", "aria-label": name, "data-scroll": `detail:${key}` },
    header,
    diagram || h("p", { class: "empty" }, none),
  );
}

const UNUSED_TABLE = "The analysis found no function that reads or writes it.";
const UNUSED_FUNCTION = "The analysis found no table it reads or writes, and nothing it starts.";

function detail(view: FlowView, state: FlowHash, diagram: BuildDiagram): HTMLElement {
  const table = view.selected;
  if (!table) return h("div", {});
  return detailPane(
    table.name,
    table.key,
    h(
      "header",
      { class: "dhead" },
      h(
        "div",
        { class: "dtitle" },
        h("h2", {}, table.name),
        kindTag("tailordbType", `TailorDB · ${table.namespace}`),
        graphqlTag(table.graphql),
      ),
      table.erdHref !== undefined &&
        h(
          "a",
          { class: "studio-button erd", href: table.erdHref, target: "_top" },
          "Open in ERD",
          glyph(ExternalLink, "ext"),
        ),
    ),
    flowDiagram(
      view.app,
      table.key,
      (leftOut, expanded) => diagram(table.key, leftOut, expanded),
      state,
      UNUSED_TABLE,
    ),
    UNUSED_TABLE,
  );
}

function emptyList(view: FlowView): HTMLElement {
  return h(
    "div",
    { class: "status" },
    h("p", {}, view.scope ? "It has no tables to list." : "This application has no tables."),
  );
}

/**
 * Put the page header and the band above the list, beside the detail, while there is a list.
 * @param page - Page from `pageOf`
 * @param listed - Whether the screen shows a list
 */
function showList(page: Page, listed: boolean): void {
  page.shell.classList.toggle("flow-shell", listed);
  if (!listed) {
    page.shell.style.removeProperty("--list-width");
    shownPosition.clear();
  }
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
 * @param diagram - Lays out the flow through a table without the tables left out
 */
export function renderFlow(
  root: HTMLElement,
  view: FlowView,
  state: FlowHash,
  handlers: FlowHandlers,
  diagram: BuildDiagram,
): void {
  const page = pageOf(root, DATA_FLOW_PAGE);
  const current = currentState(view, state);
  const focused = focusKey(root);
  const refreshFocused = document.activeElement === page.refresh;
  resetPage(page, handlers);
  const listed = view.counts.all > 0;
  showList(page, listed);
  page.tools.replaceChildren(...(listed ? [] : [modeSwitch(false, current, handlers)]));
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
  page.body.className = "view flow";
  page.body.replaceChildren(
    listed
      ? flowPage(page.shell, tableList(view, current, handlers), detail(view, current, diagram))
      : emptyList(view),
  );
  revealCurrent(root);
  if (refreshFocused) page.refresh.focus({ preventScroll: true });
  else if (focused !== undefined) {
    [...root.querySelectorAll<HTMLElement>("[data-focus]")]
      .find((el) => el.dataset.focus === focused)
      ?.focus({ preventScroll: true });
  }
}

function modeSwitch(byFunction: boolean, state: FlowHash, handlers: FlowHandlers): HTMLElement {
  const option = (label: string, on: boolean) =>
    onClick(
      h(
        "button",
        { type: "button", "aria-pressed": String(byFunction === on), "data-focus": `mode:${on}` },
        label,
      ),
      () => {
        if (byFunction === on) return;
        handlers.navigate(
          on
            ? {
                byFunction: true,
                showAll: state.showAll,
                ...(state.scope !== undefined && { scope: state.scope }),
              }
            : { showAll: state.showAll, ...(state.scope !== undefined && { scope: state.scope }) },
        );
      },
    );
  return h(
    "div",
    { class: "studio-segmented", role: "group", "aria-label": "List by" },
    option("Tables", false),
    option("Functions", true),
  );
}

let functionFilter = "";

function functionList(view: FunctionsView, state: FlowHash, handlers: FlowHandlers): HTMLElement {
  const items: HTMLElement[] = [];
  for (const group of view.groups) {
    if (view.groups.length > 1) items.push(h("li", { class: "ns studio-label" }, group.title));
    for (const row of group.rows) {
      items.push(
        h(
          "li",
          {},
          h(
            "a",
            {
              class: "trow",
              href: flowHash({ ...state, fn: row.key, open: undefined }),
              "aria-current": row.selected ? "true" : undefined,
              "data-focus": `fn:${row.key}`,
            },
            h(
              "span",
              { class: "tbody" },
              listName(row.name),
              h("span", { class: "tsum" }, row.summary),
            ),
          ),
        ),
      );
    }
  }
  const list = h("ul", { "data-scroll": "list:functions" }, ...items);
  const search = h("input", {
    class: "studio-input table-filter",
    type: "search",
    placeholder: `Filter ${view.count} functions`,
    "aria-label": "Filter functions",
    "data-focus": "fn-filter",
    value: functionFilter,
  });
  filterList("functions", list, search, view.scope?.key, (query) => (functionFilter = query));
  return h(
    "nav",
    { class: "tables", "aria-label": "Functions" },
    modeSwitch(true, state, handlers),
    search,
    list,
  );
}

function functionDetail(view: FunctionsView, state: FlowHash, diagram: BuildDiagram): HTMLElement {
  const fn = view.selected;
  if (!fn) return h("div", {});
  return detailPane(
    fn.name,
    fn.key,
    h(
      "header",
      { class: "dhead" },
      h(
        "div",
        { class: "dtitle" },
        h("h2", {}, fn.name),
        kindTag(fn.kind, fn.label),
        fn.source !== undefined && h("span", { class: "dsrc studio-mono" }, fn.source),
      ),
      fn.untraced.length > 0 &&
        h(
          "span",
          {
            class: "untraced",
            title: fn.untraced.map((line) => line.source).join("\n"),
          },
          `${fn.untraced.length} ${fn.untraced.length === 1 ? "line" : "lines"} not traced`,
        ),
    ),
    flowDiagram(
      view.app,
      fn.key,
      (leftOut, expanded) => diagram(fn.key, leftOut, expanded),
      state,
      UNUSED_FUNCTION,
    ),
    UNUSED_FUNCTION,
  );
}

/**
 * Render the Data flow screen listed by function.
 * @param root - Element the screen is rendered into
 * @param view - View derived by `buildFunctionsView`
 * @param state - The state the view was built from, for links
 * @param handlers - Callbacks for user interaction
 * @param diagram - Lays out the flow through a function
 */
export function renderFunctions(
  root: HTMLElement,
  view: FunctionsView,
  state: FlowHash,
  handlers: FlowHandlers,
  diagram: BuildDiagram,
): void {
  const page = pageOf(root, DATA_FLOW_PAGE);
  const current = { ...state, ...(view.selected && { fn: view.selected.key }) };
  const focused = focusKey(root);
  const refreshFocused = document.activeElement === page.refresh;
  resetPage(page, handlers);
  const listed = view.count > 0;
  showList(page, listed);
  page.tools.replaceChildren(...(listed ? [] : [modeSwitch(true, current, handlers)]));
  page.band.className = "band scope";
  page.band.replaceChildren(
    ...(view.scope
      ? [
          h("span", {}, view.scope.label),
          onClick(
            h(
              "button",
              { class: "studio-button", type: "button", "data-focus": "scope" },
              "Show every function",
            ),
            () => handlers.navigate({ ...current, scope: undefined }),
          ),
        ]
      : []),
    ...untracedLines(view),
  );
  page.body.className = "view flow";
  page.body.replaceChildren(
    listed
      ? flowPage(
          page.shell,
          functionList(view, current, handlers),
          functionDetail(view, current, diagram),
        )
      : h(
          "div",
          { class: "status" },
          h("p", {}, view.scope ? "It has no functions." : "This application has no functions."),
        ),
  );
  revealCurrent(root);
  if (refreshFocused) page.refresh.focus({ preventScroll: true });
  else if (focused !== undefined) {
    [...root.querySelectorAll<HTMLElement>("[data-focus]")]
      .find((el) => el.dataset.focus === focused)
      ?.focus({ preventScroll: true });
  }
}
