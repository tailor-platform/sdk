import type { AppGraph, GraphEdge, GraphNode, NodeKind } from "@tailor-platform/sdk/cli";

export interface GraphIndex {
  nodes: Map<string, GraphNode>;
  children: Map<string, GraphNode[]>;
  outgoing: Map<string, GraphEdge[]>;
  incoming: Map<string, GraphEdge[]>;
  edges: GraphEdge[];
}

/** The one card that stands for all executors. */
export const EXECUTORS_CARD = "executors";
/** The one card that stands for all workflows and their jobs. */
export const WORKFLOWS_CARD = "workflows";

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

type SourceRef = NonNullable<GraphNode["source"]>;

/** A line whose reference the analysis could not follow, and how many functions reach it. */
export interface Untraced {
  source: string;
  functions: number;
  reason: "name" | "notAnalyzed";
}

/**
 * Show a source path from the project, without the `../` that leads out of the config's folder.
 * @param source - File and line as the analysis recorded them
 * @returns `file:line`, or the file alone when the line is unknown
 */
export function where(source: SourceRef): string {
  const file = source.file.replace(/^(?:\.\.?\/)+/, "");
  return source.line === undefined ? file : `${file}:${source.line}`;
}

/**
 * The lines the analysis could not follow in these nodes: a name held in a variable, or a
 * function whose code was not analyzed. Each line counts once, with the functions that reach it.
 * @param nodes - Nodes to look in
 * @returns The lines, the one most functions reach first
 */
export function untracedOf(nodes: GraphNode[]): Untraced[] {
  const lines = new Map<string, Untraced>();
  const add = (key: string, source: string, reason: Untraced["reason"]) => {
    const line = lines.get(key);
    if (line) line.functions += 1;
    else lines.set(key, { source, functions: 1, reason });
  };
  const keyOf = (source: SourceRef) => `${source.file}:${source.line ?? ""}`;
  for (const node of nodes) {
    const refs = new Map(node.unresolved?.map((source) => [keyOf(source), source]));
    for (const [key, source] of refs) add(key, where(source), "name");
    if (node.attrs?.analyzed === false)
      add(`node:${node.id}`, node.source ? where(node.source) : node.name, "notAnalyzed");
  }
  return [...lines.values()].toSorted(
    (a, b) => b.functions - a.functions || a.source.localeCompare(b.source),
  );
}

/**
 * Names of the nodes code uses that the config does not declare, such as a secret.
 * @param nodes - Nodes to look in
 * @returns Their names with what holds them, such as `vault/secret`; a holder whose own
 *   entries are listed is left out
 */
export function undeclaredOf(nodes: GraphNode[]): string[] {
  const names = nodes
    .filter((node) => node.attrs?.declared === false)
    .map((node) => node.id.slice(node.id.indexOf(":") + 1));
  return names.filter((name) => !names.some((other) => other.startsWith(`${name}/`)));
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
