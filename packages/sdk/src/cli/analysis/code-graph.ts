import * as path from "pathe";
import { scanBundle } from "./code-scan";
import {
  compare,
  finalizeGraph,
  nodeId,
  type AppGraph,
  type GraphEdge,
  type GraphNode,
  type Relation,
  type SourceRef,
} from "./graph";
import { createOriginLookup } from "./provenance";

export interface FunctionBundle {
  /** Id of the graph node the function belongs to. */
  nodeId: string;
  /** Bundled code, with an inline sourcemap for its references to be attributed. */
  code: string;
}

function expectsCode(node: GraphNode): boolean {
  switch (node.kind) {
    case "resolver":
    case "authHook":
    case "workflowJob":
      return true;
    case "executor":
      return node.attrs?.runsCode === true;
    default:
      return false;
  }
}

function compareSource(a: SourceRef, b: SourceRef): number {
  return compare(a.file, b.file) || (a.line ?? 0) - (b.line ?? 0);
}

function assignJobParents(nodes: GraphNode[], edges: readonly GraphEdge[]): GraphNode[] {
  const jobIds = new Set(nodes.filter((n) => n.kind === "workflowJob").map((n) => n.id));
  const started = new Map<string, string[]>();
  for (const edge of edges) {
    if (edge.relation !== "start" || !jobIds.has(edge.from) || !jobIds.has(edge.to)) continue;
    started.set(edge.from, [...(started.get(edge.from) ?? []), edge.to]);
  }

  const mainJobOf = (workflow: GraphNode) => {
    const named = workflow.attrs?.mainJob;
    return typeof named === "string"
      ? nodes.find((n) => n.id === named)
      : nodes.find((n) => n.kind === "workflowJob" && n.parent === workflow.id);
  };
  const mainJobIds = new Set(
    nodes.filter((n) => n.kind === "workflow").flatMap((n) => mainJobOf(n)?.id ?? []),
  );
  const parentOf = new Map<string, string>();
  const workflows = nodes
    .filter((n) => n.kind === "workflow")
    .toSorted((a, b) => compare(a.name, b.name));
  for (const workflow of workflows) {
    const mainJob = mainJobOf(workflow);
    if (!mainJob) continue;
    const queue = [mainJob.id];
    const visited = new Set(queue);
    for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
      if (!parentOf.has(id)) parentOf.set(id, workflow.id);
      for (const next of started.get(id) ?? []) {
        if (visited.has(next) || mainJobIds.has(next)) continue;
        visited.add(next);
        queue.push(next);
      }
    }
  }

  return nodes.map((node) => {
    const parent = parentOf.get(node.id);
    return node.kind === "workflowJob" && node.parent === undefined && parent !== undefined
      ? { ...node, parent }
      : node;
  });
}

/**
 * Add the references found in function code to a config graph and finalize it.
 * Only references in the project's own files count; those in SDK or dependency code are ignored.
 * Edges whose endpoints are not nodes are dropped, and workflow jobs get the first workflow,
 * by name, whose main job starts them without passing through another workflow's main job.
 * Functions expected to have code but without a bundle get `attrs.analyzed = false`.
 * @param app - Application metadata
 * @param app.name - Application name
 * @param configGraph - Nodes and edges declared by the configuration
 * @param configGraph.nodes - Nodes declared by the configuration
 * @param configGraph.edges - Edges declared by the configuration
 * @param functions - Bundled functions with the node each belongs to
 * @param baseDir - Real path of the config file's directory, which sources are relative to
 * @returns The finalized graph
 */
export function mergeCodeGraph(
  app: { name: string },
  configGraph: { nodes: GraphNode[]; edges: GraphEdge[] },
  functions: readonly FunctionBundle[],
  baseDir: string,
): AppGraph {
  const nodes = [...configGraph.nodes];
  const edges = [...configGraph.edges];
  const nodeIds = new Set(nodes.map((n) => n.id));
  const addNode = (node: GraphNode) => {
    if (nodeIds.has(node.id)) return;
    nodeIds.add(node.id);
    nodes.push(node);
  };

  const typeIdsByName = new Map<string, string[]>();
  for (const node of nodes) {
    if (node.kind !== "tailordbType") continue;
    typeIdsByName.set(node.name, [...(typeIdsByName.get(node.name) ?? []), node.id]);
  }

  const unresolvedById = new Map<string, SourceRef[]>();
  for (const fn of functions.toSorted((a, b) => compare(a.nodeId, b.nodeId))) {
    const lookup = createOriginLookup(fn.code);
    const sourceAt = (offset: number): SourceRef | undefined => {
      const origin = lookup(offset);
      return origin?.project
        ? { file: path.relative(baseDir, origin.file), line: origin.line }
        : undefined;
    };
    const addEdge = (to: string, relation: Relation, source: SourceRef) => {
      edges.push({ from: fn.nodeId, to, relation, origin: "code", source });
    };

    const scan = scanBundle(fn.code);
    for (const [hits, relation] of [
      [scan.reads, "read"],
      [scan.writes, "write"],
    ] as const) {
      for (const hit of hits) {
        const source = sourceAt(hit.offset);
        if (!source) continue;
        for (const typeId of typeIdsByName.get(hit.table) ?? []) addEdge(typeId, relation, source);
      }
    }
    for (const hit of scan.secrets) {
      const source = sourceAt(hit.offset);
      if (!source) continue;
      const vaultId = nodeId("secretVault", hit.vault);
      const secretId = nodeId("secret", hit.vault, hit.name);
      addNode({ id: vaultId, kind: "secretVault", name: hit.vault, attrs: { declared: false } });
      addNode({
        id: secretId,
        kind: "secret",
        name: hit.name,
        parent: vaultId,
        attrs: { declared: false },
      });
      addEdge(secretId, "readSecret", source);
    }
    for (const hit of scan.starts) {
      const source = sourceAt(hit.offset);
      if (!source) continue;
      addEdge(
        nodeId(hit.kind === "workflow" ? "workflow" : "workflowJob", hit.name),
        "start",
        source,
      );
    }
    const unresolved = scan.unresolved.flatMap((hit) => sourceAt(hit.offset) ?? []);
    if (unresolved.length > 0) {
      unresolvedById.set(fn.nodeId, [...(unresolvedById.get(fn.nodeId) ?? []), ...unresolved]);
    }
  }

  const bundled = new Set(functions.map((fn) => fn.nodeId));
  const withUnresolved = nodes.map((node) => {
    if (expectsCode(node) && !bundled.has(node.id)) {
      return { ...node, attrs: { ...node.attrs, analyzed: false } };
    }
    const refs = unresolvedById.get(node.id);
    if (!refs) return node;
    const unique = new Map(refs.map((ref) => [`${ref.file}:${ref.line}`, ref]));
    return { ...node, unresolved: [...unique.values()].toSorted(compareSource) };
  });
  const connected = edges.filter((e) => nodeIds.has(e.from) && nodeIds.has(e.to));
  return finalizeGraph(app, assignJobParents(withUnresolved, connected), connected);
}
