import type { AppGraph, GraphEdge, GraphNode, NodeKind } from "@tailor-platform/sdk/cli";

export interface GraphIndex {
  nodes: Map<string, GraphNode>;
  children: Map<string, GraphNode[]>;
  outgoing: Map<string, GraphEdge[]>;
  incoming: Map<string, GraphEdge[]>;
  edges: GraphEdge[];
}

export const KIND_LABELS: Record<NodeKind, string> = {
  staticWebsite: "Static website",
  application: "Application",
  aiGateway: "AI gateway",
  auth: "Auth",
  idp: "IdP",
  resolverNamespace: "Resolver",
  executor: "Executor",
  workflow: "Workflow",
  tailordb: "TailorDB",
  secretVault: "Secret vault",
  tailordbType: "Table",
  resolver: "Resolver",
  workflowJob: "Job",
  secret: "Secret",
  oauth2Client: "OAuth2 client",
  machineUser: "Machine user",
  authHook: "Hook",
};

function push<T>(map: Map<string, T[]>, key: string, value: T): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function byName(a: { name: string }, b: { name: string }): number {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/**
 * Index a graph for lookups by node, parent and edge endpoint. Edges whose endpoints are missing are dropped.
 * @param graph - Application graph
 * @returns The index; children are sorted by name
 */
export function indexGraph(graph: AppGraph): GraphIndex {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const children = new Map<string, GraphNode[]>();
  for (const node of graph.nodes.toSorted(byName)) {
    if (node.parent !== undefined) push(children, node.parent, node);
  }
  const edges = graph.edges.filter((edge) => nodes.has(edge.from) && nodes.has(edge.to));
  const outgoing = new Map<string, GraphEdge[]>();
  const incoming = new Map<string, GraphEdge[]>();
  for (const edge of edges) {
    push(outgoing, edge.from, edge);
    push(incoming, edge.to, edge);
  }
  return { nodes, children, outgoing, incoming, edges };
}

export function count(n: number, singular: string, plural = `${singular}s`): string {
  return `${n} ${n === 1 ? singular : plural}`;
}

export function nodesOfKind(g: GraphIndex, kind: NodeKind): GraphNode[] {
  return [...g.nodes.values()].filter((node) => node.kind === kind).toSorted(byName);
}

export function childrenOf(g: GraphIndex, id: string, kind?: NodeKind): GraphNode[] {
  return (g.children.get(id) ?? []).filter((node) => kind === undefined || node.kind === kind);
}

export function edgesOut(
  g: GraphIndex,
  id: string,
  ...relations: GraphEdge["relation"][]
): GraphEdge[] {
  return (g.outgoing.get(id) ?? []).filter((edge) => relations.includes(edge.relation));
}

export function edgesIn(
  g: GraphIndex,
  id: string,
  ...relations: GraphEdge["relation"][]
): GraphEdge[] {
  return (g.incoming.get(id) ?? []).filter((edge) => relations.includes(edge.relation));
}

export function isFlagged(node: GraphNode): boolean {
  return (
    (node.unresolved?.length ?? 0) > 0 ||
    node.attrs?.declared === false ||
    node.attrs?.analyzed === false
  );
}

/**
 * Whether an executor runs when records of a table change.
 * @param g - Graph index
 * @param executor - Executor node
 * @returns True for a record trigger on a TailorDB table
 */
export function runsOnTableChange(g: GraphIndex, executor: GraphNode): boolean {
  return (
    executor.attrs?.trigger === "record" &&
    edgesOut(g, executor.id, "trigger").some(
      (edge) => g.nodes.get(edge.to)?.kind === "tailordbType",
    )
  );
}
