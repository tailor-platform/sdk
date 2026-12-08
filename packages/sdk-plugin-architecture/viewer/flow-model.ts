import {
  childrenOf,
  count,
  edgesIn,
  edgesOut,
  indexGraph,
  KIND_LABELS,
  nodesOfKind,
  untracedOf,
  where,
  type GraphIndex,
  type Untraced,
} from "./graph";
import { EXECUTORS_CARD, WORKFLOWS_CARD } from "./model";
import type { AppGraph, GraphEdge, GraphNode, NodeKind } from "@tailor-platform/sdk/cli";

/** What the Data flow screen keeps in the URL hash. */
export interface FlowHash {
  /** Table id without its `tailordbType:` prefix, such as `main/Order`. */
  table?: string;
  /** Overview card the list is narrowed to: a service id, or the executors or workflows card. */
  scope?: string;
  showAll: boolean;
}

export interface FlowState extends FlowHash {
  erdHref?: string;
}

export interface TableRow {
  key: string;
  name: string;
  namespace: string;
  /** Places in the code that write the table; functions sharing a helper line count once. */
  writers: number;
  /** Places in the code that read the table, counted like `writers`. */
  readers: number;
  triggers: number;
  selected: boolean;
}

interface FlowStep {
  verb: "writes" | "starts";
  kind: NodeKind;
  name: string;
  /** Data flow key of the table it writes, to link to it. */
  table?: string;
}

export interface FlowItem {
  id: string;
  kind: NodeKind;
  name: string;
  label: string;
  source?: string;
  next: FlowStep[];
}

export type UseRelation = "write" | "read" | "userProfile";

export interface FlowUse {
  relation: UseRelation;
  /** Where the functions touch the table, when they all do it on the same line. */
  source?: string;
  /** Functions that touch the table there; more than one when they share a helper. */
  items: FlowItem[];
}

export interface FlowEffect {
  /** Table events the executor runs on, such as `create`; empty when the trigger names none. */
  events: string[];
  item: FlowItem;
}

interface SelectedTable {
  key: string;
  name: string;
  namespace: string;
  erdHref?: string;
  /** Operations GraphQL clients can run on the table directly, when they include a write. */
  clientWrites?: string[];
  uses: FlowUse[];
  effects: FlowEffect[];
}

export interface FlowView {
  app: string;
  counts: { used: number; all: number };
  showAll: boolean;
  scope?: { key: string; label: string };
  tables: TableRow[];
  selected?: SelectedTable;
  /** Lines in functions whose reference the analysis could not follow, so the flow may miss them. */
  untraced: Untraced[];
}

const TABLE_PREFIX = "tailordbType:";
const WRITE_OPERATIONS = ["create", "update", "delete"];
const EVENTS: [event: string, label: string][] = [
  ["created", "create"],
  ["updated", "update"],
  ["deleted", "delete"],
];

function uniqueFrom(edges: GraphEdge[]): Map<string, GraphEdge> {
  const first = new Map<string, GraphEdge>();
  for (const edge of edges) if (!first.has(edge.from)) first.set(edge.from, edge);
  return first;
}

function sourceOf(edge: GraphEdge | undefined, node: GraphNode): string | undefined {
  const source = edge?.source ?? node.source;
  return source && where(source);
}

function namespaceOf(g: GraphIndex, table: GraphNode): string {
  return (table.parent === undefined ? undefined : g.nodes.get(table.parent))?.name ?? "";
}

function isUsed(g: GraphIndex, table: GraphNode): boolean {
  return edgesIn(g, table.id, "read", "write", "trigger").length > 0;
}

function touchedBy(g: GraphIndex, functions: GraphNode[], ...relations: GraphEdge["relation"][]) {
  return new Set(functions.flatMap((fn) => edgesOut(g, fn.id, ...relations).map((e) => e.to)));
}

function scopeOf(
  g: GraphIndex,
  key: string | undefined,
): { label: string; tables: Set<string> } | undefined {
  if (key === EXECUTORS_CARD) {
    return {
      label: "Tables executors use",
      tables: touchedBy(g, nodesOfKind(g, "executor"), "read", "write", "trigger"),
    };
  }
  if (key === WORKFLOWS_CARD) {
    return {
      label: "Tables workflow jobs use",
      tables: touchedBy(g, nodesOfKind(g, "workflowJob"), "read", "write"),
    };
  }
  const node = key === undefined ? undefined : g.nodes.get(key);
  if (node?.kind === "tailordb") {
    return {
      label: `Tables in ${node.name}`,
      tables: new Set(childrenOf(g, node.id, "tailordbType").map((table) => table.id)),
    };
  }
  if (node?.kind === "resolverNamespace") {
    return {
      label: `Tables ${node.name} resolvers use`,
      tables: touchedBy(g, childrenOf(g, node.id, "resolver"), "read", "write"),
    };
  }
  return undefined;
}

function itemOf(
  g: GraphIndex,
  edge: GraphEdge,
  next: FlowStep[] = [],
  ownSource = false,
): FlowItem {
  const node = g.nodes.get(edge.from);
  if (!node) throw new Error(`Unknown node ${edge.from}`);
  const operation = node.attrs?.operation;
  const source = sourceOf(ownSource ? undefined : edge, node);
  return {
    id: node.id,
    kind: node.kind,
    name: node.name,
    label:
      node.kind === "executor" && typeof operation === "string"
        ? `${KIND_LABELS.executor} · ${operation}`
        : KIND_LABELS[node.kind],
    ...(source !== undefined && { source }),
    next,
  };
}

function nextSteps(g: GraphIndex, executor: GraphNode): FlowStep[] {
  const steps = (verb: FlowStep["verb"], edges: GraphEdge[]) =>
    [...new Set(edges.map((edge) => edge.to))].flatMap((id) => {
      const node = g.nodes.get(id);
      if (!node) return [];
      return [
        {
          verb,
          kind: node.kind,
          name: node.name,
          ...(node.kind === "tailordbType" && { table: tableKey(node.id) }),
        },
      ];
    });
  return [
    ...steps("writes", edgesOut(g, executor.id, "write")),
    ...steps("starts", edgesOut(g, executor.id, "start", "invoke")),
  ];
}

function eventsOf(executor: GraphNode): string[] {
  const detail = executor.attrs?.triggerDetail;
  if (typeof detail !== "string") return [];
  return detail.split(",").map((event) => event.split(".").at(-1) ?? event);
}

function effectsOf(g: GraphIndex, table: GraphNode): FlowEffect[] {
  const order = (effect: FlowEffect) =>
    effect.events.length === 0
      ? EVENTS.length
      : EVENTS.findIndex(([, label]) => label === effect.events[0]);
  return [...uniqueFrom(edgesIn(g, table.id, "trigger")).values()]
    .flatMap((edge) => {
      const executor = g.nodes.get(edge.from);
      if (!executor) return [];
      const events = eventsOf(executor);
      return [
        {
          events: EVENTS.filter(([event]) => events.includes(event)).map(([, label]) => label),
          item: itemOf(g, edge, nextSteps(g, executor)),
        },
      ];
    })
    .toSorted((a, b) => order(a) - order(b) || a.item.name.localeCompare(b.item.name));
}

const USE_ORDER: UseRelation[] = ["write", "read", "userProfile"];

function byLine(g: GraphIndex, table: GraphNode, relation: GraphEdge["relation"]) {
  const lines = new Map<string, GraphEdge[]>();
  for (const edge of uniqueFrom(edgesIn(g, table.id, relation)).values()) {
    const line = edge.source ? `${edge.source.file}:${edge.source.line ?? ""}` : edge.from;
    lines.set(line, [...(lines.get(line) ?? []), edge]);
  }
  return [...lines.values()];
}

function usesOf(g: GraphIndex, table: GraphNode): FlowUse[] {
  return USE_ORDER.flatMap((relation) =>
    byLine(g, table, relation)
      .map((edges): FlowUse => {
        const shared = edges.length > 1 ? edges[0]?.source : undefined;
        if (!shared) return { relation, items: edges.map((edge) => itemOf(g, edge)) };
        return {
          relation,
          source: where(shared),
          items: edges
            .map((edge) => itemOf(g, edge, [], true))
            .toSorted((a, b) => a.name.localeCompare(b.name)),
        };
      })
      .toSorted(
        (a, b) =>
          b.items.length - a.items.length ||
          (a.source ?? a.items[0]?.name ?? "").localeCompare(b.source ?? b.items[0]?.name ?? ""),
      ),
  );
}

function clientWritesOf(g: GraphIndex, table: GraphNode): string[] | undefined {
  const parent = table.parent === undefined ? undefined : g.nodes.get(table.parent);
  const operations = table.attrs?.gqlOperations ?? parent?.attrs?.gqlOperations;
  if (typeof operations !== "string") return undefined;
  const granted = new Set(operations.split(","));
  const writes = WRITE_OPERATIONS.filter((operation) => granted.has(operation));
  return writes.length > 0 ? writes : undefined;
}

function erdLink(erdHref: string | undefined, table: GraphNode): string | undefined {
  return erdHref === undefined
    ? undefined
    : `${erdHref}#${new URLSearchParams({ table: table.name }).toString()}`;
}

/**
 * The key a table is selected by in the Data flow URL.
 * @param id - Table node id
 * @returns The id without its kind prefix
 */
export function tableKey(id: string): string {
  return id.startsWith(TABLE_PREFIX) ? id.slice(TABLE_PREFIX.length) : id;
}

/**
 * Derive the Data flow screen: the tables to list, and for the selected one what uses it and
 * what runs when it changes.
 * @param graph - Application graph
 * @param state - Selected table, the overview card the list is narrowed to, filter and ERD link
 * @returns The view to render
 */
export function buildFlowView(graph: AppGraph, state: FlowState): FlowView {
  const g = indexGraph(graph);
  const all = nodesOfKind(g, "tailordbType").toSorted(
    (a, b) =>
      namespaceOf(g, a).localeCompare(namespaceOf(g, b)) ||
      Number(isUsed(g, b)) - Number(isUsed(g, a)) ||
      a.name.localeCompare(b.name),
  );
  const scope = scopeOf(g, state.scope);
  const scoped = scope ? all.filter((table) => scope.tables.has(table.id)) : all;
  const used = scoped.filter((table) => isUsed(g, table));
  const listed = state.showAll ? scoped : used;
  const selected = listed.find((table) => tableKey(table.id) === state.table) ?? listed[0];
  const writers = (table: GraphNode) => byLine(g, table, "write").length;
  const readers = (table: GraphNode) => byLine(g, table, "read").length;
  const triggers = (table: GraphNode) => uniqueFrom(edgesIn(g, table.id, "trigger")).size;
  const erdHref = selected && erdLink(state.erdHref, selected);
  const clientWrites = selected && clientWritesOf(g, selected);
  return {
    app: graph.app.name,
    counts: { used: used.length, all: scoped.length },
    untraced: untracedOf([
      ...nodesOfKind(g, "resolver"),
      ...nodesOfKind(g, "executor"),
      ...nodesOfKind(g, "workflowJob"),
      ...nodesOfKind(g, "authHook"),
    ]),
    showAll: state.showAll,
    ...(scope && state.scope !== undefined && { scope: { key: state.scope, label: scope.label } }),
    tables: listed.map((table) => ({
      key: tableKey(table.id),
      name: table.name,
      namespace: namespaceOf(g, table),
      writers: writers(table),
      readers: readers(table),
      triggers: triggers(table),
      selected: table === selected,
    })),
    ...(selected && {
      selected: {
        key: tableKey(selected.id),
        name: selected.name,
        namespace: namespaceOf(g, selected),
        ...(erdHref !== undefined && { erdHref }),
        ...(clientWrites !== undefined && { clientWrites }),
        uses: usesOf(g, selected),
        effects: effectsOf(g, selected),
      },
    }),
  };
}

/**
 * Summarize how code uses a table, for its row in the table list.
 * @param row - Table row
 * @returns Writers, readers and executors run on change, or that nothing uses it
 */
export function usageSummary(row: TableRow): string {
  const parts = [
    row.writers > 0 && `${count(row.writers, "write")}`,
    row.readers > 0 && `${count(row.readers, "read")}`,
    row.triggers > 0 && `${row.triggers} on change`,
  ].filter((part) => part !== false);
  return parts.length > 0 ? parts.join(" · ") : "Not used by code";
}

/**
 * Write the Data flow state as a URL hash.
 * @param state - Selected table, scope and filter
 * @returns The hash, with its leading `#`, or an empty string for the default state
 */
export function flowHash(state: FlowHash): string {
  const params = new URLSearchParams();
  if (state.table !== undefined) params.set("table", state.table);
  if (state.scope !== undefined) params.set("scope", state.scope);
  if (state.showAll) params.set("all", "1");
  const text = params.toString();
  return text === "" ? "" : `#${text}`;
}

/**
 * Read the Data flow state from a URL hash.
 * @param hash - `location.hash`
 * @returns Selected table, scope and filter
 */
export function parseFlowHash(hash: string): FlowHash {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const table = params.get("table") ?? undefined;
  const scope = params.get("scope") ?? undefined;
  return {
    ...(table !== undefined && { table }),
    ...(scope !== undefined && { scope }),
    showAll: params.get("all") === "1",
  };
}
