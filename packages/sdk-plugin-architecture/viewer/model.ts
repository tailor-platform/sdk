import {
  childrenOf,
  count,
  edgesOut,
  indexGraph,
  undeclaredOf,
  untracedOf,
  KIND_LABELS,
  nodesOfKind,
  runsOnTableChange,
  type GraphIndex,
  type Untraced,
} from "./graph";
import type { AppGraph, GraphNode, NodeKind } from "@tailor-platform/sdk/cli";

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
  /** Data flow of the tables the card's functions use, when the host has a Data flow tab. */
  href?: string;
}
export interface EdgeView {
  from: string;
  to: string;
  style: "solid" | "dashed";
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

/** The one card that stands for all executors. */
export const EXECUTORS_CARD = "executors";
/** The one card that stands for all workflows and their jobs. */
export const WORKFLOWS_CARD = "workflows";

const GROUP_CARD: Partial<Record<NodeKind, string>> = {
  executor: EXECUTORS_CARD,
  workflow: WORKFLOWS_CARD,
  workflowJob: WORKFLOWS_CARD,
};

const FLOW_CARD_KINDS = new Set<CardKind>([
  "resolverNamespace",
  "executor",
  "workflow",
  "tailordb",
]);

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

function edgeViews(g: GraphIndex, cards: ReadonlySet<string>): EdgeView[] {
  const merged = new Map<string, EdgeView>();
  for (const edge of g.edges) {
    const fromNode = g.nodes.get(edge.from);
    const toNode = g.nodes.get(edge.to);
    const from = fromNode && cardIdOf(g, fromNode);
    const to = toNode && cardIdOf(g, toNode);
    if (from === undefined || to === undefined || from === to) continue;
    if (!cards.has(from) || !cards.has(to)) continue;
    const style = edge.origin === "config" ? "solid" : "dashed";
    const key = JSON.stringify([from, to]);
    const existing = merged.get(key);
    if (existing) {
      if (style === "solid") existing.style = style;
    } else {
      merged.set(key, { from, to, style });
    }
  }
  return [...merged.values()];
}

function withFlowLink(card: CardView, dataFlowHref: string | undefined): CardView {
  if (dataFlowHref === undefined || !FLOW_CARD_KINDS.has(card.kind)) return card;
  return { ...card, href: `${dataFlowHref}#${new URLSearchParams({ scope: card.id }).toString()}` };
}

/**
 * Derive the architecture overview from a graph: one card per service, executors and
 * workflows as one card each, and the lines between them.
 * @param graph - Application graph
 * @param dataFlowHref - Data flow tab that resolver, executor, workflow and TailorDB cards link to
 * @returns The view to render
 */
export function buildView(graph: AppGraph, dataFlowHref?: string): View {
  const g = indexGraph(graph);
  const columns = COLUMNS.map(({ title, kinds }) => ({
    title,
    cards: kinds
      .flatMap((kind) => cardsOf(g, kind))
      .map((card) => withFlowLink(card, dataFlowHref)),
  }));
  const cards = columns.flatMap((column) => column.cards);
  return {
    app: graph.app.name,
    columns,
    edges: edgeViews(g, new Set(cards.map((card) => card.id))),
    kinds: [...new Set(cards.map((card) => card.kind))],
  };
}
