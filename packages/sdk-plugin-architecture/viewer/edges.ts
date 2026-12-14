import type { EdgeView } from "./model";

/** How a line is drawn while a card or line is chosen. */
type EdgeState = "plain" | "lit" | "dim" | "selected";

export interface EdgeLook {
  state: EdgeState;
  /** Show the number of relations behind the line on it, as a button that chooses it. */
  pill: boolean;
}

export interface EdgeEvents {
  look(edge: EdgeView): EdgeLook;
  pick(edge: EdgeView): void;
  /** Label for the line's pill, read by screen readers. */
  label(edge: EdgeView): string;
  /** Focus key of the line's pill, so focus can come back to it after a redraw. */
  focusKey(edge: EdgeView): string;
}

/** The DOM of one card, used to anchor edges to it. */
export interface CardAnchor {
  column: number;
  box: HTMLElement;
}

type Side = "left" | "right";

interface End {
  key: string;
  left: number;
  right: number;
  y: number;
}

interface Route {
  edge: EdgeView;
  from: End;
  to: End;
  fromSide: Side;
  toSide: Side;
  sameColumn: boolean;
  lane: string;
}

const SVG_NS = "http://www.w3.org/2000/svg";
const LANE_START = 14;
const LANE_SPAN = 30;
const LANE_STEP = 6;
const PORT_SPAN = 24;
const PORT_STEP = 8;

function arrowMarker(id: string): SVGMarkerElement {
  const marker = document.createElementNS(SVG_NS, "marker");
  for (const [name, value] of Object.entries({
    id,
    viewBox: "0 0 10 10",
    refX: "9",
    refY: "5",
    markerWidth: "7",
    markerHeight: "7",
    orient: "auto",
  })) {
    marker.setAttribute(name, value);
  }
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", "M0 0L10 5L0 10z");
  marker.append(path);
  return marker;
}

/**
 * Create the decorative SVG layer that {@link drawEdges} draws into.
 * @returns An empty, aria-hidden SVG with the arrow marker defined
 */
export function edgeLayer(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("aria-hidden", "true");
  const defs = document.createElementNS(SVG_NS, "defs");
  defs.append(arrowMarker("arrow"), arrowMarker("arrow-lit"), arrowMarker("arrow-selected"));
  svg.append(defs);
  return svg;
}

function push<T>(map: Map<string, T[]>, key: string, value: T): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function spacing(count: number, span: number, step: number): number {
  return count < 2 ? 0 : Math.min(step, span / (count - 1));
}

const PILL_W = 34;
const PILL_H = 24;

function shortCount(n: number): string {
  return n < 1000 ? String(n) : `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
}

function collides(placed: { x: number; y: number }[], at: { x: number; y: number }): boolean {
  return placed.some((p) => Math.abs(p.x - at.x) < PILL_W && Math.abs(p.y - at.y) < PILL_H);
}

/**
 * Put a pill on its own line: the middle of the vertical segment first, then further along it,
 * then along the horizontal segments, so a displaced pill still sits on the line it counts.
 */
function placePill(
  placed: { x: number; y: number }[],
  route: { x1: number; x: number; x2: number; y1: number; y2: number },
) {
  const { x1, x, x2, y1, y2 } = route;
  const top = Math.min(y1, y2);
  const bottom = Math.max(y1, y2);
  const mid = (y1 + y2) / 2;
  const candidates = [{ x, y: mid }];
  for (let step = PILL_H; mid - step >= top || mid + step <= bottom; step += PILL_H) {
    if (mid + step <= bottom) candidates.push({ x, y: mid + step });
    if (mid - step >= top) candidates.push({ x, y: mid - step });
  }
  for (const [y, from] of [
    [y1, x1],
    [y2, x2],
  ] as const) {
    const dir = Math.sign(from - x);
    for (let dx = PILL_W; dir !== 0 && Math.abs(dx) < Math.abs(from - x) - PILL_W / 2; dx += PILL_W)
      candidates.push({ x: x + dir * dx, y });
  }
  let at = candidates.find((candidate) => !collides(placed, candidate)) ?? { x, y: mid };
  while (collides(placed, at)) at = { x: at.x, y: at.y + PILL_H };
  placed.push(at);
  return at;
}

/**
 * Draw edges as orthogonal lines between cards. The vertical segment sits just
 * before the target card, lines into the same target are spread a few pixels
 * apart, and lines within one column bulge out to its right.
 * @param svg - Layer created by {@link edgeLayer}, positioned over `container`
 * @param container - Element the coordinates are relative to
 * @param edges - Edges to draw
 * @param cards - Card anchors by card id
 * @param pills - Layer over `container` that the count buttons go in
 * @param events - How each line looks and what choosing it does
 */
export function drawEdges(
  svg: SVGSVGElement,
  container: HTMLElement,
  edges: EdgeView[],
  cards: Map<string, CardAnchor>,
  pills: HTMLElement,
  events: EdgeEvents,
): void {
  for (const path of svg.querySelectorAll(":scope > path")) path.remove();
  pills.replaceChildren();
  const placed: { x: number; y: number }[] = [];
  const origin = container.getBoundingClientRect();
  const endOf = (card: string): End | undefined => {
    const anchor = cards.get(card);
    if (!anchor) return undefined;
    const box = anchor.box.getBoundingClientRect();
    return {
      key: card,
      left: box.left - origin.left,
      right: box.right - origin.left,
      y: box.top - origin.top + box.height / 2,
    };
  };

  const ports = new Map<string, Route[]>();
  const lanes = new Map<string, Route[]>();
  const routes: Route[] = [];
  for (const edge of edges) {
    const from = endOf(edge.from);
    const to = endOf(edge.to);
    const fromColumn = cards.get(edge.from)?.column ?? 0;
    const toColumn = cards.get(edge.to)?.column ?? 0;
    if (!from || !to) continue;
    const sameColumn = toColumn === fromColumn;
    const toSide: Side = toColumn > fromColumn ? "left" : "right";
    const route: Route = {
      edge,
      from,
      to,
      fromSide: toColumn >= fromColumn ? "right" : "left",
      toSide,
      sameColumn,
      lane: sameColumn ? `column:${toColumn}` : `card:${edge.to}:${toSide}`,
    };
    routes.push(route);
    push(ports, from.key + route.fromSide, route);
    push(ports, to.key + route.toSide, route);
    push(lanes, route.lane, route);
  }

  for (const route of routes) {
    const { edge, from, to, fromSide, toSide } = route;
    const port = (end: End, side: Side) => {
      const list = ports.get(end.key + side) ?? [route];
      const index = list.indexOf(route) - (list.length - 1) / 2;
      return end.y + index * spacing(list.length, PORT_SPAN, PORT_STEP);
    };
    const shared = lanes.get(route.lane) ?? [route];
    const lane = LANE_START + shared.indexOf(route) * spacing(shared.length, LANE_SPAN, LANE_STEP);
    const x1 = from[fromSide];
    const x2 = to[toSide];
    const x = route.sameColumn
      ? Math.max(x1, x2) + lane
      : toSide === "left"
        ? x2 - lane
        : x2 + lane;
    const y1 = port(from, fromSide);
    const y2 = port(to, toSide);
    const d = `M${x1} ${y1}H${x}V${y2}H${x2}`;
    const { state, pill } = events.look(edge);
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", d);
    path.setAttribute("class", `edge ${state}${edge.style === "dashed" ? " code" : ""}`);
    path.setAttribute(
      "marker-end",
      `url(#${state === "selected" ? "arrow-selected" : state === "lit" ? "arrow-lit" : "arrow"})`,
    );
    const hit = document.createElementNS(SVG_NS, "path");
    hit.setAttribute("d", d);
    hit.setAttribute("class", "edge-hit");
    hit.addEventListener("click", () => events.pick(edge));
    const title = document.createElementNS(SVG_NS, "title");
    title.textContent = events.label(edge);
    hit.append(title);
    svg.append(path, hit);
    if (pill) {
      const at = placePill(placed, { x1, x, x2, y1, y2 });
      const button = document.createElement("button");
      button.type = "button";
      button.className = state === "selected" ? "pill selected" : "pill";
      button.style.left = `${at.x}px`;
      button.style.top = `${at.y}px`;
      button.textContent = shortCount(edge.lines.length);
      button.setAttribute("aria-label", events.label(edge));
      button.setAttribute("aria-pressed", String(state === "selected"));
      button.title = events.label(edge);
      button.dataset.focus = events.focusKey(edge);
      button.addEventListener("click", () => events.pick(edge));
      pills.append(button);
    }
  }
}
