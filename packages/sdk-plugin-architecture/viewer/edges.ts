import type { EdgeView } from "./model";

/** The DOM of one card, used to anchor edges to the card or to one of its rows. */
export interface CardAnchor {
  column: number;
  box: HTMLElement;
  head: HTMLElement;
  rows: Map<string, HTMLElement>;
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

function arrowMarker(id: string, active: boolean): SVGMarkerElement {
  const marker = document.createElementNS(SVG_NS, "marker");
  for (const [name, value] of Object.entries({
    id,
    viewBox: "0 0 10 10",
    refX: "9",
    refY: "5",
    markerWidth: active ? "6" : "7",
    markerHeight: active ? "6" : "7",
    orient: "auto",
  })) {
    marker.setAttribute(name, value);
  }
  if (active) marker.classList.add("act");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", "M0 0L10 5L0 10z");
  marker.append(path);
  return marker;
}

/**
 * Create the decorative SVG layer that {@link drawEdges} draws into.
 * @returns An empty, aria-hidden SVG with the arrow markers defined
 */
export function edgeLayer(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("aria-hidden", "true");
  const defs = document.createElementNS(SVG_NS, "defs");
  defs.append(arrowMarker("arrow", false), arrowMarker("arrow-active", true));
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

/**
 * Draw edges as orthogonal lines between cards. The vertical segment sits just
 * before the target card, lines into the same target are spread a few pixels
 * apart, and lines within one column bulge out to its right.
 * @param svg - Layer created by {@link edgeLayer}, positioned over `container`
 * @param container - Element the coordinates are relative to
 * @param edges - Edges to draw
 * @param cards - Card anchors by card id
 */
export function drawEdges(
  svg: SVGSVGElement,
  container: HTMLElement,
  edges: EdgeView[],
  cards: Map<string, CardAnchor>,
): void {
  for (const path of svg.querySelectorAll(":scope > path")) path.remove();
  const origin = container.getBoundingClientRect();
  const endOf = (card: string, row: string | undefined): End | undefined => {
    const anchor = cards.get(card);
    if (!anchor) return undefined;
    const box = anchor.box.getBoundingClientRect();
    const target = (row === undefined ? undefined : anchor.rows.get(row)) ?? anchor.head;
    const rect = target.getBoundingClientRect();
    return {
      key: JSON.stringify([card, row]),
      left: box.left - origin.left,
      right: box.right - origin.left,
      y: rect.top - origin.top + rect.height / 2,
    };
  };

  const ports = new Map<string, Route[]>();
  const lanes = new Map<string, Route[]>();
  const routes: Route[] = [];
  for (const edge of edges) {
    const from = endOf(edge.from, edge.fromRow);
    const to = endOf(edge.to, edge.toRow);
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

  const rank = (edge: EdgeView) => (edge.active ? 2 : edge.dimmed ? 0 : 1);
  for (const route of routes.toSorted((a, b) => rank(a.edge) - rank(b.edge))) {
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
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", `M${x1} ${port(from, fromSide)}H${x}V${port(to, toSide)}H${x2}`);
    path.setAttribute(
      "class",
      ["edge", edge.style === "dashed" && "code", edge.active && "act", edge.dimmed && "off"]
        .filter(Boolean)
        .join(" "),
    );
    path.setAttribute("marker-end", edge.active ? "url(#arrow-active)" : "url(#arrow)");
    svg.append(path);
  }
}
