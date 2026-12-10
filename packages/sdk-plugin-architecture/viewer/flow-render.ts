import { ArrowRight, ChevronRight, ExternalLink, TriangleAlert } from "lucide-static";
import { h, icon, onClick, type Child } from "./dom";
import {
  flowHash,
  usageSummary,
  type FnRow,
  type FnSection,
  type FnStep,
  type FunctionsView,
  type FlowEffect,
  type FlowHash,
  type FlowItem,
  type FlowUse,
  type FlowView,
  type UseRelation,
} from "./flow-model";
import { styleOf } from "./icons";
import { pageOf, resetPage, type Handlers, type Page, type PageSpec } from "./page";
import type { NodeKind } from "@tailor-platform/sdk/cli";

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

/** Hide the rows whose name does not contain `query`, and the group titles left with none. */
/**
 * The row the list on screen showed as current last time, so a filter is cleared only when the
 * reader navigates: to another row, or back into this list from the other one.
 */
const shownCurrent = new Map<string, string | undefined>();

/**
 * Filter a list, but clear a saved filter that would hide a row the reader just navigated to.
 * @param name - Which list this is
 * @param list - The list
 * @param search - Its filter input
 * @param save - Keeps the filter for the next render
 */
function filterList(
  name: string,
  list: HTMLElement,
  search: HTMLInputElement,
  save: (query: string) => void,
): void {
  const apply = () => {
    save(search.value);
    hideUnmatched(list, search.value.trim().toLowerCase());
  };
  search.addEventListener("input", apply);
  apply();
  const current = list.querySelector<HTMLElement>('[aria-current="true"]');
  const key = current?.dataset.focus;
  const moved = shownCurrent.get(name) !== key;
  for (const other of shownCurrent.keys()) if (other !== name) shownCurrent.delete(other);
  shownCurrent.set(name, key);
  if (moved && current?.closest("li")?.hidden) {
    search.value = "";
    apply();
  }
}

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
            href: flowHash({ ...currentState(view, state), table: row.key }),
            "aria-current": row.selected ? "true" : undefined,
            "data-focus": `table:${row.key}`,
          },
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
  const list = h("ul", { "data-scroll": "list:tables" }, ...items);
  const search = h("input", {
    class: "studio-input table-filter",
    type: "search",
    placeholder: `Filter ${view.tables.length} tables`,
    "aria-label": "Filter tables",
    "data-focus": "table-filter",
    value: tableFilter,
  });
  filterList("tables", list, search, (query) => (tableFilter = query));
  return h(
    "nav",
    { class: "tables", "aria-label": "Tables" },
    modeSwitch(false, currentState(view, state), handlers),
    search,
    usedOnly(view, state, handlers),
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
function untracedLines(view: Pick<FlowView, "untraced">): HTMLElement[] {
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

const FUNCTION_KINDS = new Set<NodeKind>(["resolver", "executor", "workflowJob"]);

function functionHref(id: string): string {
  return flowHash({ byFunction: true, fn: id, showAll: false });
}

function who(item: FlowItem): HTMLElement {
  return h(
    "span",
    { class: "who" },
    icon(item.kind, true),
    FUNCTION_KINDS.has(item.kind)
      ? h(
          "a",
          { class: "who-name", href: functionHref(item.id), title: `What ${item.name} does` },
          item.name,
        )
      : h("span", { class: "who-name" }, item.name),
  );
}

function path(where: string): HTMLElement {
  return h("span", { class: "src studio-path", title: where }, h("span", {}, where));
}

function source(item: FlowItem): HTMLElement {
  return item.source === undefined ? h("span", {}) : path(item.source);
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
      h(
        "span",
        { class: "who" },
        glyph(ChevronRight, "chev"),
        h("span", { class: "who-name" }, helperName(where)),
      ),
      h("span", { class: "who-kind" }, `called from ${use.items.length} functions`),
      path(where),
    ),
    h(
      "ul",
      { class: "callers" },
      ...use.items.map((item) =>
        h(
          "li",
          {},
          FUNCTION_KINDS.has(item.kind)
            ? h(
                "a",
                { href: functionHref(item.id), title: `What ${item.name} does` },
                icon(item.kind, true),
                item.name,
              )
            : h("span", { title: item.source ?? item.label }, icon(item.kind, true), item.name),
        ),
      ),
    ),
  );
  details.addEventListener("toggle", () => {
    if (details.open) openShared.add(key);
    else openShared.delete(key);
  });
  return h("li", { class: "row use shared-use" }, details);
}

function useRow(use: FlowUse): HTMLElement {
  const [only] = use.items;
  if (use.items.length > 1 || !only) return sharedUse(use);
  return h(
    "li",
    { class: "row use" },
    who(only),
    h("span", { class: "who-kind" }, only.label),
    source(only),
  );
}

function useSection(title: string, uses: FlowUse[]): HTMLElement | false {
  if (uses.length === 0) return false;
  return section(title, uses.length, h("ul", { class: "studio-table" }, ...uses.map(useRow)));
}

function effectRow(effect: FlowEffect, state: FlowHash): HTMLElement {
  const steps = effect.item.next;
  return h(
    "li",
    { class: "row effect" },
    h(
      "span",
      { class: "events" },
      `on ${effect.events.length > 0 ? effect.events.join(", ") : "any change"}`,
    ),
    h(
      "span",
      { class: "runs" },
      who(effect.item),
      h("span", { class: "who-kind" }, effect.item.label),
    ),
    source(effect.item),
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

function sentenceList(words: string[], last = "or"): string {
  return words.length < 2
    ? words.join("")
    : `${words.slice(0, -1).join(", ")} ${last} ${words.at(-1)}`;
}

function section(title: string, count: number, ...children: Child[]): HTMLElement {
  return h(
    "section",
    { class: "block" },
    h(
      "h3",
      { class: "block-title" },
      title,
      count > 0 && h("span", { class: "studio-count" }, String(count)),
    ),
    ...children,
  );
}

function kindTag(kind: NodeKind, label: string): HTMLElement {
  const { icon: svg, colorVar } = styleOf(kind);
  const tag = h("span", { class: "studio-kind" }, glyph(svg, "tag-icon"), label);
  tag.style.setProperty("--tc", `var(${colorVar})`);
  return tag;
}

function detail(view: FlowView, state: FlowHash): HTMLElement {
  const table = view.selected;
  if (!table) return h("div", {});
  return h(
    "article",
    { class: "detail", "aria-label": table.name, "data-scroll": `detail:${table.key}` },
    h(
      "header",
      { class: "dhead" },
      h(
        "div",
        { class: "dtitle" },
        h("h2", {}, table.name),
        kindTag("tailordbType", `TailorDB · ${table.namespace}`),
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
        : h(
            "ul",
            { class: "studio-table" },
            ...table.effects.map((effect) => effectRow(effect, state)),
          ),
      table.clientWrites !== undefined &&
        h(
          "p",
          { class: "gql" },
          glyph(TriangleAlert, "warn"),
          `GraphQL clients can ${sentenceList(table.clientWrites)} ${table.name} directly${
            table.clientEffects
              ? `, which runs ${sentenceList(table.clientEffects, "and")} too`
              : ""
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

/**
 * Put the page header and the band above the list, beside the detail, while there is a list.
 * @param page - Page from `pageOf`
 * @param listed - Whether the screen shows a list
 */
function showList(page: Page, listed: boolean): void {
  page.shell.classList.toggle("flow-shell", listed);
  if (!listed) page.shell.style.removeProperty("--list-width");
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
  const listed = view.tables.length > 0;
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
      ? flowPage(page.shell, tableList(view, state, handlers), detail(view, current))
      : emptyList(view, state, handlers),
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
              href: flowHash({ ...state, fn: row.key }),
              "aria-current": row.selected ? "true" : undefined,
              "data-focus": `fn:${row.key}`,
            },
            h(
              "span",
              { class: "tbody" },
              h("span", { class: "tname" }, row.name),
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
  filterList("functions", list, search, (query) => (functionFilter = query));
  return h(
    "nav",
    { class: "tables", "aria-label": "Functions" },
    modeSwitch(true, state, handlers),
    search,
    list,
  );
}

function targetHref(target: { table?: string; fn?: string }): string | undefined {
  if (target.fn !== undefined) return functionHref(target.fn);
  if (target.table !== undefined) return flowHash({ table: target.table, showAll: false });
  return undefined;
}

function named(kind: NodeKind, name: string, href: string | undefined): HTMLElement {
  return h(
    "span",
    { class: "named" },
    icon(kind, true),
    href === undefined ? h("b", {}, name) : h("a", { href }, name),
  );
}

function stepChip(step: FnStep): HTMLElement {
  return h(
    "li",
    { class: "step", style: `--tc: var(${styleOf(step.kind).colorVar})` },
    step.verb !== undefined && h("span", { class: "verb" }, step.verb),
    named(step.kind, step.name, targetHref(step)),
  );
}

function fnRow(row: FnRow): HTMLElement {
  return h(
    "li",
    { class: "row fn" },
    h(
      "span",
      { class: "fn-target" },
      named(row.kind, row.name, targetHref(row)),
      row.note !== undefined && h("span", { class: "who-kind" }, row.note),
    ),
    row.source === undefined ? h("span", {}) : path(row.source),
    row.next.length > 0
      ? h(
          "span",
          { class: "fn-then" },
          glyph(ArrowRight, "arrow"),
          h("ul", { class: "steps" }, ...row.next.map(stepChip)),
        )
      : row.none !== undefined
        ? h("span", { class: "fn-then none" }, glyph(ArrowRight, "arrow"), row.none)
        : h("span", {}),
  );
}

function fnSection(part: FnSection): HTMLElement {
  return section(
    part.title,
    part.rows.length,
    h("ul", { class: "studio-table" }, ...part.rows.map(fnRow)),
  );
}

function functionDetail(view: FunctionsView): HTMLElement {
  const fn = view.selected;
  if (!fn) return h("div", {});
  return h(
    "article",
    { class: "detail", "aria-label": fn.name, "data-scroll": `detail:${fn.key}` },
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
    ...fn.sections.map(fnSection),
    fn.missing.length > 0 &&
      h("p", { class: "empty" }, `Found in code: ${fn.name} ${sentenceAnd(fn.missing)}.`),
  );
}

function sentenceAnd(words: string[]): string {
  return words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}

/**
 * Render the Data flow screen listed by function.
 * @param root - Element the screen is rendered into
 * @param view - View derived by `buildFunctionsView`
 * @param state - The state the view was built from, for links
 * @param handlers - Callbacks for user interaction
 */
export function renderFunctions(
  root: HTMLElement,
  view: FunctionsView,
  state: FlowHash,
  handlers: FlowHandlers,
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
      ? flowPage(page.shell, functionList(view, current, handlers), functionDetail(view))
      : h("div", { class: "status" }, h("p", {}, "This application has no functions.")),
  );
  revealCurrent(root);
  if (refreshFocused) page.refresh.focus({ preventScroll: true });
  else if (focused !== undefined) {
    [...root.querySelectorAll<HTMLElement>("[data-focus]")]
      .find((el) => el.dataset.focus === focused)
      ?.focus({ preventScroll: true });
  }
}
