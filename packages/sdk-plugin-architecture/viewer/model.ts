import { flowHash, type FlowHash } from "./flow-model";
import {
  childrenOf,
  count,
  edgesOut,
  EXECUTORS_CARD,
  indexGraph,
  undeclaredOf,
  untracedOf,
  where,
  KIND_LABELS,
  nodesOfKind,
  runsOnTableChange,
  WORKFLOWS_CARD,
  type GraphIndex,
  type Untraced,
} from "./graph";
import type { AppGraph, GraphEdge, GraphNode, NodeKind } from "@tailor-platform/sdk/cli";

export type CardKind = Extract<
  NodeKind,
  | "staticWebsite"
  | "application"
  | "aiGateway"
  | "auth"
  | "idp"
  | "resolverNamespace"
  | "executor"
  | "workflow"
  | "tailordb"
  | "secretVault"
>;

export interface CardView {
  id: string;
  kind: CardKind;
  title: string;
  meta: string;
  /** Things the card's code uses that the config does not declare, such as secrets. */
  undeclared: string[];
  /** Lines in the card's code whose reference the analysis could not follow. */
  untraced: Untraced[];
  /** Data flow listing the card's functions, or a TailorDB's tables, when the page can show it. */
  href?: string;
  /** Set when `href` opens another tab of the host rather than a screen of this page. */
  target?: "_top";
}
/** One relation behind a line: who uses what, and where that was found. */
export interface EdgeLine {
  who: { kind: NodeKind; name: string };
  verb: string;
  what: { kind: NodeKind; name: string };
  /** `file:line` in the project; absent for a relation declared in config without a location. */
  source?: string;
  origin: GraphEdge["origin"];
}
export interface EdgeView {
  from: string;
  to: string;
  style: "solid" | "dashed";
  /** The relations the line stands for, writes first. */
  lines: EdgeLine[];
}
export interface View {
  app: string;
  columns: { title: string; cards: CardView[] }[];
  edges: EdgeView[];
  /** Kinds of the cards shown, in column order, for the legend. */
  kinds: CardKind[];
}

const COLUMNS: { title: string; kinds: CardKind[] }[] = [
  { title: "Entry & API", kinds: ["application", "staticWebsite", "aiGateway"] },
  { title: "Auth", kinds: ["auth", "idp"] },
  { title: "Logic", kinds: ["resolverNamespace", "executor", "workflow"] },
  { title: "Data & secrets", kinds: ["tailordb", "secretVault"] },
];

const GROUP_CARD: Partial<Record<NodeKind, string>> = {
  executor: EXECUTORS_CARD,
  workflow: WORKFLOWS_CARD,
  workflowJob: WORKFLOWS_CARD,
};

const FLOW_LINK_STATES: Partial<Record<CardKind, Omit<FlowHash, "scope">>> = {
  resolverNamespace: { byFunction: true, showAll: false },
  executor: { byFunction: true, showAll: false },
  workflow: { byFunction: true, showAll: false },
  tailordb: { showAll: true },
};

const SERVICE_KINDS = new Set<NodeKind>(
  COLUMNS.flatMap((column) => column.kinds).filter((kind) => GROUP_CARD[kind] === undefined),
);

function serviceMeta(g: GraphIndex, node: GraphNode, kind: CardKind): string {
  if (node.attrs?.external === true) return `${KIND_LABELS[kind]} · external`;
  switch (kind) {
    case "application":
      return count(edgesOut(g, node.id, "expose").length, "subgraph");
    case "auth":
      return [
        count(childrenOf(g, node.id, "oauth2Client").length, "client"),
        count(childrenOf(g, node.id, "machineUser").length, "machine user"),
      ].join(" · ");
    case "resolverNamespace":
      return count(childrenOf(g, node.id, "resolver").length, "resolver");
    case "tailordb":
      return count(childrenOf(g, node.id, "tailordbType").length, "table");
    case "secretVault":
      return count(childrenOf(g, node.id, "secret").length, "secret");
    default:
      return KIND_LABELS[kind];
  }
}

function findings(nodes: GraphNode[]): Pick<CardView, "undeclared" | "untraced"> {
  return { undeclared: undeclaredOf(nodes), untraced: untracedOf(nodes) };
}

function serviceCard(g: GraphIndex, node: GraphNode, kind: CardKind): CardView {
  return {
    id: node.id,
    kind,
    title: node.name,
    meta: serviceMeta(g, node, kind),
    ...findings([node, ...childrenOf(g, node.id)]),
  };
}

function executorsCard(g: GraphIndex): CardView | undefined {
  const executors = nodesOfKind(g, "executor");
  if (executors.length === 0) return undefined;
  const onTables = executors.filter((executor) => runsOnTableChange(g, executor)).length;
  return {
    id: EXECUTORS_CARD,
    kind: "executor",
    title: "Executors",
    meta: `${executors.length} · ${onTables} on table changes`,
    ...findings(executors),
  };
}

function workflowsCard(g: GraphIndex): CardView | undefined {
  const workflows = nodesOfKind(g, "workflow");
  const jobs = nodesOfKind(g, "workflowJob");
  if (workflows.length === 0 && jobs.length === 0) return undefined;
  return {
    id: WORKFLOWS_CARD,
    kind: "workflow",
    title: "Workflows",
    meta: `${workflows.length} · ${count(jobs.length, "job")}`,
    ...findings([...workflows, ...jobs]),
  };
}

function cardsOf(g: GraphIndex, kind: CardKind): CardView[] {
  if (kind === "executor" || kind === "workflow") {
    const card = kind === "executor" ? executorsCard(g) : workflowsCard(g);
    return card ? [card] : [];
  }
  return nodesOfKind(g, kind).map((node) => serviceCard(g, node, kind));
}

function cardIdOf(g: GraphIndex, node: GraphNode): string | undefined {
  const group = GROUP_CARD[node.kind];
  if (group !== undefined) return group;
  if (SERVICE_KINDS.has(node.kind)) return node.id;
  const parent = node.parent === undefined ? undefined : g.nodes.get(node.parent);
  return parent && SERVICE_KINDS.has(parent.kind) ? parent.id : undefined;
}

export const RECORD_EVENTS: Record<string, string> = {
  created: "create",
  updated: "update",
  deleted: "delete",
};

function triggerVerb(from: GraphNode, to: GraphNode): string {
  const detail = from.attrs?.triggerDetail;
  const events =
    typeof detail === "string"
      ? detail.split(",").map((e) => (e.split(".").at(-1) ?? e).replaceAll("_", " "))
      : [];
  switch (to.kind) {
    case "tailordbType": {
      const labels = events.map((event) => RECORD_EVENTS[event]).filter((e) => e !== undefined);
      return labels.length > 0 ? `runs on ${labels.join(", ")} of` : "runs on changes to";
    }
    case "idp":
      return events.length > 0
        ? `runs when a user is ${events.join(" or ")} in`
        : "runs on users of";
    case "workflow":
      return events.length > 0 ? `runs on ${events.join(", ")} of` : "runs on runs of";
    case "resolver":
      return "runs after";
    default:
      return "runs on";
  }
}

function verbOf(edge: GraphEdge, from: GraphNode, to: GraphNode): string {
  switch (edge.relation) {
    case "read":
      return "reads";
    case "write":
      return "writes";
    case "readSecret":
      return "reads secret";
    case "start":
    case "invoke":
      return "starts";
    case "expose":
      return "serves";
    case "auth":
      return to.kind === "machineUser" ? "runs as" : "signs users in with";
    case "idProvider":
      return "uses as identity provider";
    case "userProfile":
      return "keeps user profiles in";
    case "origin":
      return "accepts requests from";
    case "trigger":
      return triggerVerb(from, to);
  }
}

const LINE_ORDER: GraphEdge["relation"][] = [
  "write",
  "read",
  "readSecret",
  "start",
  "invoke",
  "trigger",
];

function lineOrder(edge: GraphEdge): number {
  const index = LINE_ORDER.indexOf(edge.relation);
  return index === -1 ? LINE_ORDER.length : index;
}

function lineOf(edge: GraphEdge, from: GraphNode, to: GraphNode): EdgeLine {
  const source = edge.source ?? (edge.origin === "config" ? from.source : undefined);
  return {
    who: { kind: from.kind, name: from.name },
    verb: verbOf(edge, from, to),
    what: { kind: to.kind, name: to.name },
    ...(source !== undefined && { source: where(source) }),
    origin: edge.origin,
  };
}

function edgeViews(g: GraphIndex, cards: ReadonlySet<string>): EdgeView[] {
  type Found = { edge: GraphEdge; from: GraphNode; to: GraphNode };
  const merged = new Map<string, EdgeView & { found: Found[] }>();
  for (const edge of g.edges) {
    const fromNode = g.nodes.get(edge.from);
    const toNode = g.nodes.get(edge.to);
    const from = fromNode && cardIdOf(g, fromNode);
    const to = toNode && cardIdOf(g, toNode);
    if (!fromNode || !toNode || from === undefined || to === undefined || from === to) continue;
    if (!cards.has(from) || !cards.has(to)) continue;
    const found = { edge, from: fromNode, to: toNode };
    const style = edge.origin === "config" ? "solid" : "dashed";
    const key = JSON.stringify([from, to]);
    const existing = merged.get(key);
    if (existing) {
      if (style === "solid") existing.style = style;
      existing.found.push(found);
    } else {
      merged.set(key, { from, to, style, lines: [], found: [found] });
    }
  }
  return [...merged.values()].map(({ found, ...view }) => ({
    ...view,
    lines: found
      .toSorted(
        (a, b) =>
          lineOrder(a.edge) - lineOrder(b.edge) ||
          a.from.name.localeCompare(b.from.name) ||
          a.to.name.localeCompare(b.to.name),
      )
      .map(({ edge, from, to }) => lineOf(edge, from, to)),
  }));
}

function withFlowLink(g: GraphIndex, card: CardView, dataFlowHref: string | undefined): CardView {
  const state = FLOW_LINK_STATES[card.kind];
  if (dataFlowHref === undefined || !state || g.nodes.get(card.id)?.attrs?.external === true) {
    return card;
  }
  return {
    ...card,
    href: `${dataFlowHref}${flowHash({ ...state, scope: card.id })}`,
    ...(dataFlowHref !== "" && { target: "_top" }),
  };
}

/**
 * Derive the architecture overview from a graph: one card per service, executors and
 * workflows as one card each, and the lines between them.
 * @param graph - Application graph
 * @param dataFlowHref - Data flow tab that this project's resolver, executor, workflow and TailorDB
 * cards link to; an empty string links to the Data flow screen of the same page
 * @returns The view to render
 */
export function buildView(graph: AppGraph, dataFlowHref?: string): View {
  const g = indexGraph(graph);
  const columns = COLUMNS.map(({ title, kinds }) => ({
    title,
    cards: kinds
      .flatMap((kind) => cardsOf(g, kind))
      .map((card) => withFlowLink(g, card, dataFlowHref)),
  }));
  const cards = columns.flatMap((column) => column.cards);
  return {
    app: graph.app.name,
    columns,
    edges: edgeViews(g, new Set(cards.map((card) => card.id))),
    kinds: [...new Set(cards.map((card) => card.kind))],
  };
}
