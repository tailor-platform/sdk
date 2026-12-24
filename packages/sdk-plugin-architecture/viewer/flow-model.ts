import {
  childrenOf,
  count,
  edgesIn,
  edgesOut,
  EXECUTORS_CARD,
  indexGraph,
  KIND_LABELS,
  nodesOfKind,
  untracedOf,
  where,
  WORKFLOWS_CARD,
  type GraphIndex,
  type Untraced,
} from "./graph";
import type { AppGraph, GraphEdge, GraphNode, NodeKind } from "@tailor-platform/sdk/cli";

/** What the Data flow screen keeps in the URL hash. */
export interface FlowHash {
  /** List functions instead of tables. */
  byFunction?: boolean;
  /** Id of the function shown when listing functions, such as `resolver:orders/createOrder`. */
  fn?: string;
  /** Table id without its `tailordbType:` prefix, such as `main/Order`. */
  table?: string;
  /** Overview card the list is narrowed to: a service id, or the executors or workflows card. */
  scope?: string;
  /** Times each card of the diagram was opened for more next steps, by the card's key. */
  open?: Record<string, number>;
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

interface SelectedTable {
  key: string;
  name: string;
  namespace: string;
  /** Whether code reads, writes or runs on the table, so it stays listed with "Used by code only". */
  used: boolean;
  erdHref?: string;
  /** Every GraphQL operation, in CRUD order, with whether the table is open to it. */
  graphql: { operation: string; allowed: boolean }[];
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
function uniqueFrom(edges: GraphEdge[]): Map<string, GraphEdge> {
  const first = new Map<string, GraphEdge>();
  for (const edge of edges) if (!first.has(edge.from)) first.set(edge.from, edge);
  return first;
}

function namespaceOf(g: GraphIndex, table: GraphNode): string {
  return (table.parent === undefined ? undefined : g.nodes.get(table.parent))?.name ?? "";
}

function isUsed(g: GraphIndex, table: GraphNode): boolean {
  return edgesIn(g, table.id, "read", "write", "trigger", "userProfile").length > 0;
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

/**
 * The record events an executor's trigger names.
 * @param executor - Executor node
 * @returns Events such as `created`, without their prefix
 */
export function eventsOf(executor: GraphNode): string[] {
  const detail = executor.attrs?.triggerDetail;
  if (typeof detail !== "string") return [];
  return detail.split(",").map((event) => event.split(".").at(-1) ?? event);
}

function byLine(g: GraphIndex, table: GraphNode, relation: GraphEdge["relation"]) {
  const lines = new Map<string, GraphEdge[]>();
  for (const edge of uniqueFrom(edgesIn(g, table.id, relation)).values()) {
    const line = edge.source ? `${edge.source.file}:${edge.source.line ?? ""}` : edge.from;
    lines.set(line, [...(lines.get(line) ?? []), edge]);
  }
  return [...lines.values()];
}

const CRUD = ["create", "read", "update", "delete"];

function graphqlOf(table: GraphNode): SelectedTable["graphql"] {
  const listed = table.attrs?.gqlOperations;
  const open = new Set(typeof listed === "string" ? listed.split(",") : []);
  return CRUD.map((operation) => ({ operation, allowed: open.has(operation) }));
}

/**
 * The namespace the ERD tab draws: it exports the application's first TailorDB in config order.
 * @param g - Graph index
 * @returns That namespace's name, or undefined when the graph does not say
 */
function erdNamespace(g: GraphIndex): string | undefined {
  return [...g.nodes.values()].find((node) => node.kind === "tailordb" && node.attrs?.order === 0)
    ?.name;
}

function erdLink(g: GraphIndex, erdHref: string | undefined, table: GraphNode): string | undefined {
  if (erdHref === undefined || namespaceOf(g, table) !== erdNamespace(g)) return undefined;
  return `${erdHref}#${new URLSearchParams({ table: table.name }).toString()}`;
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
 * Derive the Data flow screen: the tables to list, and which one is selected.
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
  const named = (table: GraphNode) => tableKey(table.id) === state.table;
  const showAll = state.showAll || (!used.some(named) && scoped.some(named));
  const listed = showAll ? scoped : used;
  const selected = listed.find(named) ?? listed[0];
  const writers = (table: GraphNode) => byLine(g, table, "write").length;
  const readers = (table: GraphNode) => byLine(g, table, "read").length;
  const triggers = (table: GraphNode) => uniqueFrom(edgesIn(g, table.id, "trigger")).size;
  const erdHref = selected && erdLink(g, state.erdHref, selected);
  return {
    app: graph.app.name,
    counts: { used: used.length, all: scoped.length },
    untraced: untracedOf([
      ...nodesOfKind(g, "resolver"),
      ...nodesOfKind(g, "executor"),
      ...nodesOfKind(g, "workflowJob"),
      ...nodesOfKind(g, "authHook"),
    ]),
    showAll,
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
        used: used.includes(selected),
        graphql: graphqlOf(selected),
        ...(erdHref !== undefined && { erdHref }),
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
  if (state.byFunction === true) params.set("by", "function");
  if (state.fn !== undefined) params.set("fn", state.fn);
  if (state.table !== undefined) params.set("table", state.table);
  if (state.scope !== undefined) params.set("scope", state.scope);
  if (state.showAll) params.set("all", "1");
  for (const [key, times] of Object.entries(state.open ?? {})) {
    for (let i = 0; i < times; i++) params.append("open", key);
  }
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
  const fn = params.get("fn") ?? undefined;
  const open: Record<string, number> = {};
  for (const key of params.getAll("open")) open[key] = (open[key] ?? 0) + 1;
  return {
    ...(params.get("by") === "function" && { byFunction: true }),
    ...(fn !== undefined && { fn }),
    ...(table !== undefined && { table }),
    ...(scope !== undefined && { scope }),
    ...(Object.keys(open).length > 0 && { open }),
    showAll: params.get("all") === "1",
  };
}

/** What a Data flow list showed last: its current row, and the card it was narrowed to. */
export interface ListPosition {
  row?: string;
  scope?: string;
}

/**
 * Whether the reader navigated in a Data flow list: to another row, into a card's list, or back
 * from the other list. Widening a card's list to every row does not count, so a filter typed in
 * it goes on to search every row.
 * @param last - What the list showed last, or undefined when the other list, or an empty one, was
 * shown since
 * @param now - What the list shows now
 * @returns True when a filter that hides the current row should be cleared
 */
export function navigatedSince(last: ListPosition | undefined, now: ListPosition): boolean {
  return last?.row !== now.row || (now.scope !== undefined && last?.scope !== now.scope);
}

/** Hash of the Architecture screen in a page that shows both Architecture and Data flow. */
export const ARCHITECTURE_HASH = "#architecture";

/**
 * Hash of Data flow's default state in a page that shows both Architecture and Data flow,
 * where an empty hash shows Architecture. {@link parseFlowHash} reads it as the default state.
 */
export const DATA_FLOW_HASH = "#data-flow";

/**
 * The screen a page that shows both Architecture and Data flow shows for a URL hash.
 * @param hash - `location.hash`
 * @returns `architecture` for an empty hash or {@link ARCHITECTURE_HASH}, otherwise `dataFlow`
 */
export function screenOfHash(hash: string): "architecture" | "dataFlow" {
  return hash === "" || hash === ARCHITECTURE_HASH ? "architecture" : "dataFlow";
}

/**
 * Write the Data flow state as a URL hash in a page that shows both Architecture and Data flow.
 * @param state - Selected table, scope and filter
 * @returns {@link flowHash}, or {@link DATA_FLOW_HASH} for the default state
 */
export function inPageFlowHash(state: FlowHash): string {
  return flowHash(state) || DATA_FLOW_HASH;
}

interface FunctionRow {
  key: string;
  name: string;
  kind: NodeKind;
  summary: string;
  selected: boolean;
}

interface FunctionGroup {
  title: string;
  rows: FunctionRow[];
}

interface SelectedFunction {
  key: string;
  name: string;
  kind: NodeKind;
  label: string;
  source?: string;
  untraced: Untraced[];
}

export interface FunctionsView {
  app: string;
  scope?: { key: string; label: string };
  groups: FunctionGroup[];
  count: number;
  selected?: SelectedFunction;
  untraced: Untraced[];
}

function functionScope(g: GraphIndex, key: string | undefined) {
  if (key === EXECUTORS_CARD) return { label: "Executors", kinds: ["executor"] as NodeKind[] };
  if (key === WORKFLOWS_CARD)
    return { label: "Workflow jobs", kinds: ["workflowJob"] as NodeKind[] };
  const node = key === undefined ? undefined : g.nodes.get(key);
  if (node?.kind === "resolverNamespace") {
    return {
      label: `Resolvers in ${node.name}`,
      kinds: ["resolver"] as NodeKind[],
      namespace: node.id,
    };
  }
  return undefined;
}

function distinctTargets(edges: GraphEdge[]): number {
  return new Set(edges.map((edge) => edge.to)).size;
}

function functionSummary(g: GraphIndex, fn: GraphNode): string {
  const writes = distinctTargets(edgesOut(g, fn.id, "write"));
  const reads = distinctTargets(edgesOut(g, fn.id, "read"));
  const starts = distinctTargets(edgesOut(g, fn.id, "start", "invoke"));
  const parts = [
    writes > 0 && count(writes, "write"),
    reads > 0 && count(reads, "read"),
    starts > 0 && `starts ${starts}`,
  ].filter((part) => part !== false);
  if (parts.length > 0) return parts.join(" · ");
  return fn.attrs?.analyzed === false ? "Not analyzed" : "No table use found";
}

function sourceText(source: GraphEdge["source"] | undefined): string | undefined {
  return source && where(source);
}

/**
 * The job a workflow starts with: the one its config names, or for an older graph the one no
 * other job of the workflow starts.
 * @param g - Graph index
 * @param workflow - Workflow node
 * @returns Its main job, or the first job when it cannot be told
 */
export function mainJobOf(g: GraphIndex, workflow: GraphNode): GraphNode | undefined {
  const named = workflow.attrs?.mainJob;
  const main = typeof named === "string" ? g.nodes.get(named) : undefined;
  if (main) return main;
  const jobs = childrenOf(g, workflow.id, "workflowJob");
  const ids = new Set(jobs.map((job) => job.id));
  return (
    jobs.find(
      (job) =>
        !edgesIn(g, job.id, "start").some((edge) => ids.has(edge.from) && edge.from !== job.id),
    ) ?? jobs[0]
  );
}

function selectedFunction(g: GraphIndex, fn: GraphNode): SelectedFunction {
  const source = sourceText(fn.source);
  const operation = fn.attrs?.operation;
  const parent = fn.parent === undefined ? undefined : g.nodes.get(fn.parent);
  const detail = typeof operation === "string" ? operation : parent?.name;
  return {
    key: fn.id,
    name: fn.name,
    kind: fn.kind,
    label: detail === undefined ? KIND_LABELS[fn.kind] : `${KIND_LABELS[fn.kind]} · ${detail}`,
    ...(source !== undefined && { source }),
    untraced: untracedOf([fn]),
  };
}

/**
 * Derive the Data flow screen listed by function: the resolvers, executors and workflow jobs,
 * and which one is chosen.
 * @param graph - Application graph
 * @param state - Chosen function and the overview card the list is narrowed to
 * @returns The view to render
 */
export function buildFunctionsView(graph: AppGraph, state: FlowHash): FunctionsView {
  const g = indexGraph(graph);
  const scope = functionScope(g, state.scope);
  const groups: { title: string; nodes: GraphNode[] }[] = [
    ...nodesOfKind(g, "resolverNamespace")
      .map((namespace) => ({
        title: `Resolvers · ${namespace.name}`,
        nodes: childrenOf(g, namespace.id, "resolver"),
        namespace: namespace.id,
      }))
      .filter(
        (group) =>
          !scope ||
          (scope.kinds.includes("resolver") &&
            (scope.namespace === undefined || scope.namespace === group.namespace)),
      ),
    ...(!scope || scope.kinds.includes("executor")
      ? [{ title: "Executors", nodes: nodesOfKind(g, "executor") }]
      : []),
    ...(!scope || scope.kinds.includes("workflowJob")
      ? [{ title: "Workflow jobs", nodes: nodesOfKind(g, "workflowJob") }]
      : []),
  ].filter((group) => group.nodes.length > 0);
  const listed = groups.flatMap((group) => group.nodes);
  const selected = listed.find((node) => node.id === state.fn) ?? listed[0];
  return {
    app: graph.app.name,
    ...(scope && state.scope !== undefined && { scope: { key: state.scope, label: scope.label } }),
    groups: groups.map((group) => ({
      title: group.title,
      rows: group.nodes.map((node) => ({
        key: node.id,
        name: node.name,
        kind: node.kind,
        summary: functionSummary(g, node),
        selected: node === selected,
      })),
    })),
    count: listed.length,
    ...(selected && { selected: selectedFunction(g, selected) }),
    untraced: untracedOf(listed),
  };
}
