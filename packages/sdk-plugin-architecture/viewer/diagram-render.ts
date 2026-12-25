import {
  arrivals,
  waysOf,
  isBare,
  standsAlone,
  connections,
  noteLines,
  LABEL_START,
  route,
  wordsOf,
  linesOf,
  type Diagram,
  type DiagramCard,
  type DiagramLimit,
  type DiagramSize,
} from "./diagram-model";
import { breakable, closeOnOutside, h, icon, SVG_NS, type Child } from "./dom";
import { arrowMarker } from "./edges";
import { flowHash, inPageFlowHash, tableKey, type FlowHash } from "./flow-model";
import { styleOf } from "./icons";
import { keepScroll } from "./page";

const SIZE: DiagramSize = { width: 232, height: 80, gapX: 112, gapY: 12 };
/** Next steps a button adds to a card at a time. */
export const PAGE = 20;
/** How far a wheel that counts in lines scrolls for one of them. */
const LINE_HEIGHT = 16;
/** Kept so a re-render neither closes the table picker nor scrolls a diagram the reader moved. */
let pickerOpen = false;
let legendOpen = false;
let shownTable: string | undefined;

/** The node of the box clicked in a diagram, kept for re-renders of the same one. */
let picked: { table: string; node: string } | undefined;
/** Cards opened in the diagram of each table, so coming back to it from the list keeps them. */
const opened = new Map<string, Map<string, number>>();

/** Lets go of the clicked box of the diagram on screen. */
let unpick = () => {};
let listensForEscape = false;

function unpickOnEscape(doc: Document): void {
  if (listensForEscape) return;
  listensForEscape = true;
  // Ahead of the listener that closes a popover, so that one press does only that.
  doc.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Escape" && !doc.querySelector("details.popover-details[open]")) unpick();
    },
    true,
  );
}

/** Room added around a diagram to hold a clicked card in place, kept for later re-renders. */
const room = new Map<string, { margin: string; padding: string }>();

/** Choices that could not be stored, so they last until the page is reloaded. */
const unstored = new Map<string, Set<string>>();

const storageKey = (app: string) => `tailor-studio:data-flow:left-out:${app}`;

function storedLeftOut(app: string): Set<string> {
  try {
    const keys: unknown = JSON.parse(localStorage.getItem(storageKey(app)) ?? "[]");
    return new Set(Array.isArray(keys) ? keys.filter((key) => typeof key === "string") : []);
  } catch {
    return new Set();
  }
}

function storeLeftOut(app: string, keys: Set<string>): void {
  try {
    localStorage.setItem(storageKey(app), JSON.stringify([...keys]));
    unstored.delete(app);
  } catch {
    unstored.set(app, keys);
  }
}

function svgEl(tag: string, attrs: Record<string, string>): SVGElement {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, value);
  return el;
}

const top = (row: number, size: DiagramSize) => row * (size.height + size.gapY);

let measure: CanvasRenderingContext2D | null | undefined;

/** Whether a text fits on one line of a box, or nothing can be told without a canvas. */
function fitsIn(size: DiagramSize, font: string): (text: string) => boolean {
  measure ??= document.createElement("canvas").getContext("2d");
  const context = measure;
  if (!context) return () => true;
  const family = getComputedStyle(document.body).fontFamily;
  return (text) => {
    context.font = `${font} ${family}`;
    // Less the padding and the border of a box.
    return context.measureText(text).width <= size.width - 22;
  };
}

function lines(diagram: Diagram, paths: string[], width: number, height: number): SVGElement {
  const svg = svgEl("svg", {
    class: "flow-lines",
    width: String(width),
    height: String(height),
    "aria-hidden": "true",
  });
  const defs = svgEl("defs", {});
  defs.append(arrowMarker("flow-arrow"));
  svg.append(defs);
  const ways = waysOf(diagram.lines);
  for (const [index, line] of diagram.lines.entries()) {
    svg.append(
      svgEl("path", {
        class: line.maybe ? "flow-line maybe" : "flow-line",
        d: paths[index]!,
        "marker-end": "url(#flow-arrow)",
        "data-from": line.from,
        "data-to": line.to,
        "data-label": ways[index]!,
      }),
    );
  }
  return svg;
}

function labels(
  diagram: Diagram,
  size: DiagramSize,
  { lefts, reaches, ends }: ReturnType<typeof route>,
): { el: HTMLElement; to: string; x: number; y: number; below: boolean }[] {
  const cards = new Map(diagram.cards.map((card) => [card.id, card]));
  return arrivals(diagram.lines, ends).map(({ to, label, y, below }) => {
    const card = cards.get(to)!;
    const el = h(
      "span",
      { class: "flow-label", "data-to": to, "data-label": label },
      h("span", {}, label),
    );
    const gap = lefts[card.column - 1]! + size.width;
    const start = Math.max(LABEL_START, reaches[card.column - 1]! + 4);
    el.style.width = `${lefts[card.column]! - gap - start - 4}px`;
    return { el, to, x: gap + start, y, below };
  });
}

function cardHref(card: DiagramCard, state: FlowHash): string | undefined {
  if (card.kind === "tailordbType") {
    return flowHash({ showAll: state.showAll, table: tableKey(card.node) });
  }
  // Only functions have a flow of their own besides tables.
  if (!["resolver", "executor", "workflowJob"].includes(card.kind)) return undefined;
  return flowHash({ byFunction: true, fn: card.node, showAll: false });
}

/** Bring the lines of cards to the front and fade the others. */
function light(canvas: HTMLElement, ids: string[]): void {
  const svg = canvas.querySelector(".flow-lines");
  let any = false;
  for (const path of canvas.querySelectorAll<SVGPathElement>(".flow-line")) {
    const lit = ids.includes(path.dataset.from!) || ids.includes(path.dataset.to!);
    path.classList.toggle("lit", lit);
    if (lit) svg?.append(path);
    any ||= lit;
  }
  svg?.classList.toggle("focused", any);
  const way = (el: { dataset: DOMStringMap }) => `${el.dataset.to}\n${el.dataset.label}`;
  const reached = new Set([...canvas.querySelectorAll<SVGPathElement>(".flow-line.lit")].map(way));
  for (const label of canvas.querySelectorAll<HTMLElement>(".flow-label")) {
    label.classList.toggle("lit", reached.has(way(label)));
    label.classList.toggle("faded", any && !reached.has(way(label)));
  }
}

function cardEl(card: DiagramCard, state: FlowHash, size: DiagramSize, x: number): HTMLElement {
  const href = card.selected ? undefined : cardHref(card, state);
  const words = wordsOf(card.name);
  const tall = linesOf(words, fitsIn(size, "600 14px"));
  const buttonsOnBothSides = card.before !== undefined && card.after !== undefined;
  const noteRoom = tall > 1 || buttonsOnBothSides ? 1 : 2;
  const closed = noteLines(
    card.notes.map((full, i) => ({ full, brief: card.briefs[i]! })),
    noteRoom,
    fitsIn(size, "12px"),
  );
  // Where the closed box says less than every note in full, they stand in its place when open.
  const short = closed.join("\n") !== card.notes.join("\n");
  const note = (text: string, when = "") =>
    h("span", { class: `flow-note ${text.startsWith("↺") ? "loop" : ""} ${when}` }, text);
  const children: Child[] = [
    h(
      "span",
      // Under the buttons a long name leaves no line for the kind, which the heading says too.
      { class: `flow-meta ${buttonsOnBothSides && tall > 1 ? "open-only" : ""}` },
      icon(card.kind, true),
      h("span", { class: "flow-meta-text" }, card.meta),
    ),
    h(
      "span",
      // Past two lines, smaller so that the whole name still shows.
      {
        class: `flow-name ${tall > 1 ? "long" : ""} ${tall > 2 ? "smaller" : ""} ${card.notes.length === 0 ? "alone" : ""}`,
      },
      ...breakable(words),
    ),
    card.description !== undefined &&
      h("span", { class: "flow-description open-only" }, card.description),
    ...closed.map((text) => note(text, short ? "closed-only" : "")),
    ...(short ? card.notes.map((text) => note(text, "open-only")) : []),
  ];
  const attrs = {
    class: "flow-card",
    title: href ? "Double-click to open" : undefined,
    "aria-current": card.selected ? "true" : undefined,
    "data-node": card.node,
    "data-card": card.id,
    "data-both": buttonsOnBothSides ? "" : undefined,
  };
  const el =
    href === undefined
      ? h("div", { ...attrs, tabindex: "0", "data-focus": `flow:${card.id}` }, ...children)
      : h("a", { ...attrs, href, "data-focus": `flow:${card.id}` }, ...children);
  el.style.setProperty("--tc", `var(${styleOf(card.kind).colorVar})`);
  el.style.left = `${x}px`;
  el.style.top = `${top(card.row, size)}px`;
  el.style.width = `${size.width}px`;
  el.style.setProperty("--card-height", `${size.height}px`);
  return el;
}

/** Put the state in the URL without leaving the page, so a reload or a shared link shows it. */
function keepInHash(state: FlowHash): void {
  history.replaceState(history.state, "", inPageFlowHash(state));
}

/** The buttons that draw more of the steps before and after a card, or hide them again. */
function moreEl(
  card: DiagramCard,
  size: DiagramSize,
  x: number,
  toggle: (key: string, more: boolean, card: string) => void,
  page: number,
): HTMLElement | false {
  const sides = (["before", "after"] as const).map((side) => {
    const more = card[side];
    if (!more) return {};
    const button = (label: string, text: string, key: string, add: boolean) => {
      const el = h(
        "button",
        {
          type: "button",
          class: add ? "flow-more" : "flow-more less",
          "data-tip": label,
          "aria-label": label,
          "data-focus": key,
        },
        text,
      );
      el.addEventListener("click", () => toggle(more.key, add, card.id));
      return el;
    };
    const next = Math.min(page, more.hidden);
    const hide =
      more.opened > 0 &&
      button(
        `Hide the steps added ${side} ${card.name}`,
        side === "before" ? "←−" : "−→",
        `flow-less:${more.key}`,
        false,
      );
    const show =
      more.hidden > 0 &&
      button(
        next < more.hidden
          ? `Show ${next} of ${more.hidden} more ${side} ${card.name}`
          : `Show ${more.hidden} more ${side} ${card.name}`,
        side === "before" ? `← +${more.hidden}` : `+${more.hidden} →`,
        `flow-more:${more.key}`,
        true,
      );
    return { hide, show };
  });
  // Every button that hides goes first, so one appearing does not move a button that shows.
  const buttons = [...sides.map((s) => s.hide), ...sides.map((s) => s.show)].filter(
    (el) => el !== undefined && el !== false,
  );
  if (buttons.length === 0) return false;
  const group = h("div", { class: "flow-mores" }, ...buttons);
  group.style.left = `${x + size.width - 4}px`;
  group.style.top = `${top(card.row, size) + 4}px`;
  return group;
}

/**
 * Keep an element where it is on screen while the diagram scrolls down past it. The browser does
 * this itself, so it stays put however the diagram is scrolled.
 * @param el - Element positioned from `y`, its own offsets relative to it
 * @param y - Height in the canvas where it starts
 * @param reach - How far down it may be carried
 */
function pin(el: HTMLElement, x: number, y: number, reach: number): HTMLElement {
  const anchor = h("div", { class: "flow-pin" }, el);
  anchor.style.marginTop = anchor.style.top = `${y}px`;
  const track = h("div", { class: "flow-track" }, anchor);
  track.style.left = `${x}px`;
  track.style.height = `${y + reach}px`;
  return track;
}

function revealSelected(
  scroller: HTMLElement,
  diagram: Diagram,
  lefts: number[],
  table: string,
): void {
  if (shownTable === table) return;
  shownTable = table;
  const selected = diagram.cards.find((card) => card.selected);
  if (!selected) return;
  requestAnimationFrame(() => {
    const start = lefts[selected.column]!;
    const inView =
      start >= scroller.scrollLeft &&
      start + SIZE.width <= scroller.scrollLeft + scroller.clientWidth;
    if (!inView) scroller.scrollLeft = start - (scroller.clientWidth - SIZE.width) / 2;
  });
}

/** What the dashes and the marks in the diagram mean, shown on request. */
function legend(diagram: Diagram): HTMLElement | false {
  const noted = (mark: string) =>
    diagram.cards.some((card) => card.notes.some((note) => note.startsWith(mark)));
  const unlined = [
    noted("↺") && h("li", { class: "loop" }, "↺ back to an earlier box"),
    noted("→") && h("li", {}, "→ onward to another box"),
  ].filter((entry) => entry !== false);
  const entries = [
    diagram.lines.some((line) => line.maybe) && h("li", {}, "Dashed line: may not run"),
    unlined.length > 0 && h("li", { class: "flow-legend-title" }, "Links with no line drawn"),
    ...unlined,
  ].filter((entry) => entry !== false);
  if (entries.length === 0) return false;
  const details = h(
    "details",
    { class: "popover-details flow-legend", open: legendOpen ? "" : undefined },
    h(
      "summary",
      { class: "studio-button", "aria-label": "What the marks mean", "data-focus": "flow-legend" },
      "?",
    ),
    h("ul", { class: "flow-legend-panel" }, ...entries),
  );
  details.addEventListener("toggle", () => (legendOpen = details.open));
  closeOnOutside(details.ownerDocument);
  return details;
}

function picker(diagram: Diagram, choose: (key: string, included: boolean) => void): HTMLElement {
  const out = diagram.tables.filter((table) => !table.included).length;
  const details = h(
    "details",
    { class: "popover-details flow-picker", open: pickerOpen ? "" : undefined },
    h(
      "summary",
      { class: "studio-button", "data-focus": "flow-picker" },
      "Tables in flow",
      h("span", { class: "flow-out" }, out > 0 ? `${out} left out` : ""),
    ),
    h(
      "div",
      { class: "flow-picker-panel" },
      h("p", {}, "The flow does not pass through a table you clear here."),
      h(
        "ul",
        { "data-scroll": "flow-picker" },
        ...diagram.tables.map((table) => {
          const box = h("input", { type: "checkbox", "data-focus": `flow-table:${table.key}` });
          box.checked = table.included;
          box.addEventListener("change", () => choose(table.key, box.checked));
          return h("li", {}, h("label", {}, box, table.name));
        }),
      ),
    ),
  );
  details.addEventListener("toggle", () => (pickerOpen = details.open));
  closeOnOutside(details.ownerDocument);
  return details;
}

/**
 * The flow through a table drawn from left to right, with the tables it may pass through to pick.
 * @param app - Application name, under which the picked tables are remembered
 * @param table - Key of the selected table
 * @param build - Lays out the flow without the given tables, with the given cards opened
 * @param state - The screen's state, for links
 * @param none - What to say when nothing is joined to the table
 * @returns The section, or `false` when there is nothing to show about the table
 */
export function flowDiagram(
  app: string,
  table: string,
  build: (leftOut: Set<string>, expanded: DiagramLimit["expanded"]) => Diagram,
  state: FlowHash,
  none: string,
): HTMLElement | false {
  const leftOut = unstored.get(app) ?? storedLeftOut(app);
  const expanded = state.open
    ? new Map(Object.entries(state.open))
    : (opened.get(table) ?? new Map<string, number>());
  // What a shared link opened is remembered too, for coming back to the table without it.
  if (state.open) opened.set(table, expanded);
  const diagram = build(leftOut, expanded);
  if (isBare(diagram)) return false;
  if (expanded.size > 0 && !state.open) {
    state.open = Object.fromEntries(expanded);
    keepInHash(state);
  }

  const routed = route(diagram, SIZE);
  const width = routed.lefts.at(-1)! + SIZE.width;
  const height = top(diagram.rows, SIZE) - SIZE.gapY;
  // The selected box, with what belongs to it, stays in view as the diagram scrolls down past it.
  const stick = (scroller: HTMLElement, canvas: HTMLElement) => {
    const at = scroller.scrollTop - parseFloat(canvas.style.marginTop || "0");
    const drop = Math.max(0, Math.min(at, height - SIZE.height));
    const moved = routed.dropped(drop);
    for (const index of attached) paths[index]!.setAttribute("d", moved[index]!);
  };
  const redraw = (anchor?: string) => {
    const parent = section.parentElement;
    const held = room.get(table);
    room.delete(table);
    const updated = flowDiagram(app, table, build, state, none);
    if (!parent || !updated) {
      if (held !== undefined) room.set(table, held);
      return;
    }
    const focused = document.activeElement?.getAttribute("data-focus");
    const find = (from: Element) =>
      [...from.querySelectorAll<HTMLElement>("[data-focus]")].find(
        (el) => el.dataset.focus === focused,
      );
    // A button can go once pressed, so the box it belongs to is what stays put.
    const box = (from: Element) =>
      [...from.querySelectorAll<HTMLElement>(".flow-card")].find(
        (el) => el.dataset.card === anchor,
      );
    const heldIn = (from: Element) => (anchor === undefined ? find(from) : box(from));
    const was = heldIn(section)?.getBoundingClientRect();
    keepScroll(parent, () => section.replaceWith(updated));
    // Before anything is measured, as the selected box is where the scroll position puts it.
    const settle = () => updated.querySelector(".flow-scroll")?.dispatchEvent(new Event("scroll"));
    settle();
    const now = heldIn(updated);
    const other = (focus: string) =>
      focus.startsWith("flow-more:")
        ? focus.replace("flow-more:", "flow-less:")
        : focus.replace("flow-less:", "flow-more:");
    const next =
      find(updated) ??
      (focused
        ? updated.querySelector<HTMLElement>(`[data-focus="${CSS.escape(other(focused))}"]`)
        : null) ??
      // With neither button left, as when another box draws the same steps.
      (focused?.startsWith("flow-") ? box(updated) : undefined);
    next?.focus({ preventScroll: true });
    // Steps drawn before a card push it along, so scroll by as much to leave it where it was.
    const scroll = updated.querySelector(".flow-scroll");
    if (!was || !now || !scroll?.contains(now)) return;
    const rect = now.getBoundingClientRect();
    const x = scroll.scrollLeft + rect.right - was.right;
    const y = scroll.scrollTop + rect.y - was.y;
    // Room around the canvas, when the diagram alone cannot scroll that far.
    const canvas = scroll.querySelector<HTMLElement>(".flow-canvas")!;
    // All four sides at once, or the shorthand kept below reads as empty.
    canvas.style.margin = `${Math.max(0, -y)}px 0 0 ${Math.max(0, -x)}px`;
    // Padding, since a margin after a canvas narrower than the scroll area adds nothing to scroll.
    const { paddingLeft, paddingRight, paddingTop, paddingBottom } = getComputedStyle(scroll);
    const inner = scroll.clientWidth - parseFloat(paddingLeft) - parseFloat(paddingRight);
    const tall = scroll.clientHeight - parseFloat(paddingTop) - parseFloat(paddingBottom);
    const right = x > 0 ? Math.max(0, x + inner - parseFloat(canvas.style.width)) : 0;
    const bottom = y > 0 ? Math.max(0, y + tall - parseFloat(canvas.style.height)) : 0;
    canvas.style.padding = `0 ${right}px ${bottom}px 0`;
    room.set(table, { margin: canvas.style.margin, padding: canvas.style.padding });
    scroll.scrollLeft = Math.max(0, x);
    scroll.scrollTop = Math.max(0, y);
    settle();
  };
  const toggle = (key: string, more: boolean, card: string) => {
    const next = new Map(expanded);
    if (more) next.set(key, (next.get(key) ?? 0) + 1);
    else next.delete(key);
    opened.set(table, next);
    state.open = next.size > 0 ? Object.fromEntries(next) : undefined;
    keepInHash(state);
    redraw(card);
  };
  const canvas = h("div", { class: "flow-canvas" });
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;
  if (shownTable !== table) room.clear();
  const kept = room.get(table);
  canvas.style.margin = kept?.margin ?? "";
  canvas.style.padding = kept?.padding ?? "";
  const root = diagram.cards.find((card) => card.selected);
  const reach = height - SIZE.height;
  canvas.append(lines(diagram, routed.paths, width, height));
  for (const { el, to, x, y, below } of labels(diagram, SIZE, routed)) {
    if (to === root?.id) {
      el.style[below ? "top" : "bottom"] = "2px";
      canvas.append(pin(el, x, y, reach));
      continue;
    }
    el.style.left = `${x}px`;
    if (below) el.style.top = `${y + 2}px`;
    else el.style.bottom = `calc(100% - ${y - 2}px)`;
    canvas.append(el);
  }
  // Kept in the order of the lines, as lighting them reorders the drawing.
  const paths = [...canvas.querySelectorAll<SVGPathElement>(".flow-line")];
  const attached = [...diagram.lines.keys()].filter(
    (index) => diagram.lines[index]!.from === root?.id || diagram.lines[index]!.to === root?.id,
  );
  if (picked && picked.table !== table) picked = undefined;
  const chosen = () => diagram.cards.filter((card) => card.node === picked?.node);
  const rest = () =>
    light(
      canvas,
      chosen().map((card) => card.id),
    );
  const mark = () => {
    for (const el of canvas.querySelectorAll<HTMLElement>(".flow-card")) {
      el.classList.toggle("picked", el.dataset.node === picked?.node);
      if (el.getAttribute("role") === "button") {
        el.setAttribute("aria-pressed", String(el.dataset.node === picked?.node));
      }
    }
    rest();
  };
  // A link cannot be a pressed button, so whether its lines are kept lit is said here.
  const said = h("span", { class: "flow-sr", role: "status" });
  unpick = () => {
    if (!picked) return;
    said.textContent = "No lines kept lit";
    picked = undefined;
    section.querySelector(".flow-head [role=status]")?.remove();
    mark();
  };
  unpickOnEscape(canvas.ownerDocument);
  for (const card of diagram.cards) {
    const x = routed.lefts[card.column]!;
    const el = cardEl(card, state, SIZE, x);
    el.addEventListener("pointerenter", () => light(canvas, [card.id]));
    el.addEventListener("pointerleave", rest);
    el.addEventListener("focus", () => light(canvas, [card.id]));
    el.addEventListener("blur", rest);
    const pick = () => {
      picked = picked?.node === card.node ? undefined : { table, node: card.node };
      // In place, as a redraw would take the card away before its second click.
      section.querySelector(".flow-head [role=status]")?.remove();
      mark();
      if (el instanceof HTMLAnchorElement) {
        said.textContent = picked ? `Lines of ${card.name} kept lit` : "No lines kept lit";
      }
    };
    if (el instanceof HTMLAnchorElement) {
      el.addEventListener("click", (event) => {
        // A click from the keyboard counts none, and opens the link as there is no double one.
        if (!isPlainClick(event) || event.detail === 0) return;
        event.preventDefault();
        if (event.detail === 1) pick();
      });
      el.addEventListener("dblclick", (event) => {
        if (isPlainClick(event)) location.hash = el.hash;
      });
    } else {
      el.setAttribute("role", "button");
      el.setAttribute("aria-pressed", String(picked?.node === card.node));
      el.addEventListener("click", pick);
    }
    el.addEventListener("keydown", (event) => {
      // Enter on a link opens it, so only Space keeps the lines of one lit.
      const opens = event.key === "Enter" && el instanceof HTMLAnchorElement;
      if ((event.key !== " " && event.key !== "Enter") || opens) return;
      event.preventDefault();
      pick();
    });
    const more = moreEl(card, SIZE, x, toggle, PAGE);
    if (more) el.dataset.more = String(more.childElementCount);
    if (!card.selected) {
      canvas.append(el);
      if (more) canvas.append(more);
      continue;
    }
    const y = top(card.row, SIZE);
    el.style.left = el.style.top = "0";
    canvas.append(pin(el, x, y, reach));
    if (!more) continue;
    more.style.left = "0";
    more.style.top = "4px";
    canvas.append(pin(more, x + SIZE.width - 4, y, reach));
  }
  const scroller = h("div", { class: "flow-scroll", "data-scroll": `flow:${table}` }, canvas);
  mark();
  scroller.addEventListener("scroll", () => stick(scroller, canvas));
  // The browser paints its own scrolling before any script runs, so the selected box would go with
  // it for a frame and jump back. Scrolled from here, both move in the same frame.
  scroller.addEventListener(
    "wheel",
    (event) => {
      if (event.ctrlKey) return;
      // Left to the browser, which knows how far a page is.
      if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE) return;
      const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? LINE_HEIGHT : 1;
      const sideways = event.shiftKey && event.deltaX === 0;
      const { scrollTop, scrollLeft } = scroller;
      scroller.scrollLeft += (sideways ? event.deltaY : event.deltaX) * unit;
      scroller.scrollTop += (sideways ? 0 : event.deltaY) * unit;
      // At an end, the wheel goes on to what is around the diagram.
      if (scroller.scrollTop === scrollTop && scroller.scrollLeft === scrollLeft) return;
      event.preventDefault();
      stick(scroller, canvas);
    },
    { passive: false },
  );
  revealSelected(scroller, diagram, routed.lefts, table);

  const missing = picked && chosen().length === 0 ? picked.node : undefined;
  const section: HTMLElement = h(
    "section",
    { class: "block flow-diagram" },
    h(
      "div",
      { class: "flow-head" },
      h("h3", { class: "block-title" }, "Flow"),
      legend(diagram),
      missing !== undefined &&
        h(
          "span",
          { class: "flow-key", role: "status" },
          `${missing.split(/[:/]/).at(-1)} is not drawn here`,
        ),
      diagram.tables.length > 0 &&
        picker(diagram, (key, included) => {
          const next = new Set(leftOut);
          if (included) next.delete(key);
          else next.add(key);
          storeLeftOut(app, next);
          redraw();
        }),
    ),
    standsAlone(diagram) && h("p", { class: "empty" }, none),
    scroller,
    h(
      "ul",
      { class: "flow-sr", "aria-label": "Connections in the diagram" },
      ...connections(diagram).map((words) => h("li", {}, words)),
    ),
    said,
  );
  return section;
}

/** Keys that open a link elsewhere instead of acting on the page. */
function isPlainClick(event: MouseEvent): boolean {
  return event.button === 0 && !(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey);
}
