/**
 * Kind of a node in the application graph.
 *
 * **Beta:** This API may change in future releases.
 */
export type NodeKind =
  | "application"
  | "staticWebsite"
  | "aiGateway"
  | "auth"
  | "oauth2Client"
  | "machineUser"
  | "authHook"
  | "idp"
  | "resolverNamespace"
  | "resolver"
  | "executor"
  | "workflow"
  | "workflowJob"
  | "tailordb"
  | "tailordbType"
  | "secretVault"
  | "secret";

/**
 * How one node relates to another: declared in the configuration or found in function code.
 *
 * **Beta:** This API may change in future releases.
 */
export type Relation =
  | "expose"
  | "auth"
  | "idProvider"
  | "userProfile"
  | "origin"
  | "trigger"
  | "invoke"
  | "start"
  | "read"
  | "write"
  | "readSecret";

/**
 * Location of the file and line a node or edge comes from.
 *
 * **Beta:** This API may change in future releases.
 */
export interface SourceRef {
  /** Path relative to the directory of the config file. */
  file: string;
  line?: number;
}

/**
 * A resource of the application, or a secret or table it refers to.
 *
 * **Beta:** This API may change in future releases.
 */
export interface GraphNode {
  id: string;
  kind: NodeKind;
  name: string;
  parent?: string;
  /**
   * Kind-specific details; `analyzed: false` marks a function whose code was not bundled, so not
   * scanned, and `external: true` a TailorDB, resolver namespace, Auth or IdP the application
   * declares but another application defines. `gqlOperations` lists, comma-separated, the
   * GraphQL operations clients can run directly: on a TailorDB type those its own settings or
   * else its namespace enable, empty when none; on a TailorDB the union over its types.
   * On a workflow, `mainJob` is the id of the job its config starts with. On a TailorDB the
   * application defines, `order` is its position among them in config order.
   */
  attrs?: Record<string, string | number | boolean>;
  /** The `description` of a TailorDB type, resolver or executor that has one. */
  description?: string;
  source?: SourceRef;
  /** Functions only: locations of references that could not be resolved. */
  unresolved?: SourceRef[];
}

/**
 * A relation from one node to another, with where it was found.
 *
 * **Beta:** This API may change in future releases.
 */
export interface GraphEdge {
  from: string;
  to: string;
  relation: Relation;
  origin: "config" | "code";
  source?: SourceRef;
}

/**
 * The resources of an application and how they use each other.
 *
 * **Beta:** This API may change in future releases.
 */
export interface AppGraph {
  version: 1;
  app: { name: string };
  nodes: GraphNode[];
  edges: GraphEdge[];
}

/**
 * Build the stable identifier of a graph node.
 * @param kind - Node kind
 * @param parts - Name segments identifying the node within its kind
 * @returns Identifier in the form `kind:part/part`
 */
export function nodeId(kind: NodeKind, ...parts: string[]): string {
  return `${kind}:${parts.join("/")}`;
}

export function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function edgeKey(edge: GraphEdge): string {
  return JSON.stringify([edge.from, edge.to, edge.relation, edge.origin]);
}

/**
 * Assemble a graph with de-duplicated, sorted nodes and edges so output is deterministic.
 * @param app - Application metadata
 * @param app.name - Application name
 * @param nodes - Nodes, possibly with duplicates by id (the first one is kept)
 * @param edges - Edges, possibly with duplicates (the first one's source is kept)
 * @returns The finalized graph
 */
export function finalizeGraph(
  app: { name: string },
  nodes: GraphNode[],
  edges: GraphEdge[],
): AppGraph {
  const nodeById = new Map<string, GraphNode>();
  for (const node of nodes) {
    if (!nodeById.has(node.id)) nodeById.set(node.id, node);
  }
  const edgeByKey = new Map<string, GraphEdge>();
  for (const edge of edges) {
    const key = edgeKey(edge);
    if (!edgeByKey.has(key)) edgeByKey.set(key, edge);
  }
  return {
    version: 1,
    app: { name: app.name },
    nodes: [...nodeById.values()].toSorted((a, b) => compare(a.id, b.id)),
    edges: [...edgeByKey.values()].toSorted(
      (a, b) =>
        compare(a.from, b.from) ||
        compare(a.to, b.to) ||
        compare(a.relation, b.relation) ||
        compare(a.origin, b.origin),
    ),
  };
}
