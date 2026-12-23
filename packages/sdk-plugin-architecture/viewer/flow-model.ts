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
  /** Whether code reads, writes or runs on the table, so it stays listed with "Used by code only". */
  used: boolean;
  erdHref?: string;
  /** Operations GraphQL clients can run on the table directly, when they include a write. */
  clientWrites?: string[];
  /** Executors those client writes run: the ones whose events match a write clients can make. */
  clientEffects?: string[];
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

function clientEffectsOf(effects: FlowEffect[], writes: string[] | undefined): string[] {
  if (writes === undefined) return [];
  return effects
    .filter((effect) => effect.events.length === 0 || effect.events.some((e) => writes.includes(e)))
    .map((effect) => effect.item.name);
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
  const named = (table: GraphNode) => tableKey(table.id) === state.table;
  const showAll = state.showAll || (!used.some(named) && scoped.some(named));
  const listed = showAll ? scoped : used;
  const selected = listed.find(named) ?? listed[0];
  const writers = (table: GraphNode) => byLine(g, table, "write").length;
  const readers = (table: GraphNode) => byLine(g, table, "read").length;
  const triggers = (table: GraphNode) => uniqueFrom(edgesIn(g, table.id, "trigger")).size;
  const erdHref = selected && erdLink(g, state.erdHref, selected);
  const clientWrites = selected && clientWritesOf(g, selected);
  const effects = selected ? effectsOf(g, selected) : [];
  const clientEffects = clientEffectsOf(effects, clientWrites);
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
        ...(erdHref !== undefined && { erdHref }),
        ...(clientWrites !== undefined && { clientWrites }),
        ...(clientEffects.length > 0 && { clientEffects }),
        uses: usesOf(g, selected),
        effects,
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
  return {
    ...(params.get("by") === "function" && { byFunction: true }),
    ...(fn !== undefined && { fn }),
    ...(table !== undefined && { table }),
    ...(scope !== undefined && { scope }),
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

/** Something a step leads to; a table or function to open when it has a key. */
export interface FnStep {
  verb?: string;
  kind: NodeKind;
  name: string;
  table?: string;
  fn?: string;
}

export interface FnRow {
  kind: NodeKind;
  name: string;
  note?: string;
  source?: string;
  table?: string;
  fn?: string;
  /** What happens next, one step further. */
  next: FnStep[];
  /** Said in place of `next` when nothing happens next. */
  none?: string;
}

export interface FnSection {
  title: string;
  rows: FnRow[];
}

interface SelectedFunction {
  key: string;
  name: string;
  kind: NodeKind;
  label: string;
  source?: string;
  sections: FnSection[];
  /** What it does not do, such as `writes no table`, said in one line. */
  missing: string[];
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

function eventsLabel(executor: GraphNode): string | undefined {
  const events = eventsOf(executor);
  const labels = EVENTS.filter(([event]) => events.includes(event)).map(([, label]) => label);
  if (labels.length > 0) return `on ${labels.join(", ")}`;
  return events.length > 0 ? `on ${events.join(", ")}` : undefined;
}

function fnTarget(g: GraphIndex, node: GraphNode): Pick<FnRow, "table" | "fn"> {
  if (node.kind === "tailordbType") return { table: tableKey(node.id) };
  if (node.kind === "resolver" || node.kind === "executor" || node.kind === "workflowJob") {
    return { fn: node.id };
  }
  if (node.kind === "workflow") {
    const main = mainJobOf(g, node);
    return main ? { fn: main.id } : {};
  }
  return {};
}

/**
 * The job a workflow starts with: the one its config names, or for an older graph the one no
 * other job of the workflow starts.
 * @param g - Graph index
 * @param workflow - Workflow node
 * @returns Its main job, or the first job when it cannot be told
 */
function mainJobOf(g: GraphIndex, workflow: GraphNode): GraphNode | undefined {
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

function runsOn(g: GraphIndex, table: GraphNode): FnStep[] {
  return [...uniqueFrom(edgesIn(g, table.id, "trigger")).values()].flatMap((edge) => {
    const executor = g.nodes.get(edge.from);
    if (!executor) return [];
    const events = eventsLabel(executor);
    return [
      {
        verb: events ? `runs ${events}` : "runs",
        kind: executor.kind,
        name: executor.name,
        fn: executor.id,
      },
    ];
  });
}

function stepsOf(g: GraphIndex, node: GraphNode): FnStep[] {
  if (node.kind === "workflow") {
    return jobsOf(g, node).map((job) => ({
      verb: "runs",
      kind: job.kind,
      name: job.name,
      fn: job.id,
    }));
  }
  const step =
    (verb: string) =>
    (edge: GraphEdge): FnStep[] => {
      const to = g.nodes.get(edge.to);
      return to ? [{ verb, kind: to.kind, name: to.name, ...fnTarget(g, to) }] : [];
    };
  return [
    ...[...uniqueTo(edgesOut(g, node.id, "write")).values()].flatMap(step("writes")),
    ...[...uniqueTo(edgesOut(g, node.id, "read")).values()].flatMap(step("reads")),
    ...[...uniqueTo(edgesOut(g, node.id, "start", "invoke")).values()].flatMap(step("starts")),
  ];
}

function uniqueTo(edges: GraphEdge[]): Map<string, GraphEdge> {
  const first = new Map<string, GraphEdge>();
  for (const edge of edges) if (!first.has(edge.to)) first.set(edge.to, edge);
  return first;
}

function startedBy(g: GraphIndex, fn: GraphNode): FnRow[] {
  const own = sourceText(fn.source);
  if (fn.kind === "resolver") {
    const namespace = fn.parent === undefined ? undefined : g.nodes.get(fn.parent);
    const apps = namespace
      ? edgesIn(g, namespace.id, "expose").flatMap((edge) => g.nodes.get(edge.from) ?? [])
      : [];
    const operation = typeof fn.attrs?.operation === "string" ? fn.attrs.operation : "GraphQL";
    return (apps.length > 0 ? apps : [undefined]).map((app) => ({
      kind: app?.kind ?? "resolverNamespace",
      name: app?.name ?? namespace?.name ?? fn.name,
      note: `GraphQL ${operation}`,
      ...(own !== undefined && { source: own }),
      next: [],
    }));
  }
  if (fn.kind === "executor") {
    const rows = edgesOut(g, fn.id, "trigger").flatMap((edge): FnRow[] => {
      const to = g.nodes.get(edge.to);
      if (!to) return [];
      const note = to.kind === "resolver" ? "after it runs" : eventsLabel(fn);
      const source = sourceText(edge.source) ?? own;
      return [
        {
          kind: to.kind,
          name: to.name,
          ...(note !== undefined && { note }),
          ...(source !== undefined && { source }),
          ...fnTarget(g, to),
          next: [],
        },
      ];
    });
    if (rows.length > 0) return rows;
    const trigger = fn.attrs?.trigger;
    const detail = fn.attrs?.triggerDetail;
    if (typeof trigger !== "string") return [];
    const schedule = trigger === "schedule" && typeof detail === "string";
    return [
      {
        kind: fn.kind,
        name: schedule ? detail : trigger === "incomingWebhook" ? "Incoming webhook" : trigger,
        ...(schedule && { note: "schedule" }),
        ...(own !== undefined && { source: own }),
        next: [],
      },
    ];
  }
  const workflow = fn.parent === undefined ? undefined : g.nodes.get(fn.parent);
  const callers = [
    ...edgesIn(g, fn.id, "start", "invoke"),
    ...(workflow ? edgesIn(g, workflow.id, "start", "invoke") : []),
  ];
  return [...uniqueFrom(callers).values()].flatMap((edge): FnRow[] => {
    const from = g.nodes.get(edge.from);
    if (!from) return [];
    const source = sourceText(edge.source) ?? sourceText(from.source);
    return [
      {
        kind: from.kind,
        name: from.name,
        note: edge.to === fn.id ? "starts it" : `starts ${workflow?.name ?? ""}`.trim(),
        ...(source !== undefined && { source }),
        ...fnTarget(g, from),
        next: [],
      },
    ];
  });
}

function useRows(
  g: GraphIndex,
  fn: GraphNode,
  ...relations: GraphEdge["relation"][]
): { row: FnRow; node: GraphNode }[] {
  return [...uniqueTo(edgesOut(g, fn.id, ...relations)).values()]
    .flatMap((edge) => {
      const node = g.nodes.get(edge.to);
      if (!node) return [];
      const source = sourceText(edge.source ?? (edge.origin === "config" ? fn.source : undefined));
      const row: FnRow = {
        kind: node.kind,
        name: node.name,
        ...(node.kind === "secret" && { note: "secret" }),
        ...(source !== undefined && { source }),
        ...fnTarget(g, node),
        next: [],
      };
      return [{ row, node }];
    })
    .toSorted((a, b) => a.row.name.localeCompare(b.row.name));
}

function selectedFunction(g: GraphIndex, fn: GraphNode): SelectedFunction {
  const reads = useRows(g, fn, "read", "readSecret").map(({ row }) => row);
  const writes = useRows(g, fn, "write").map(({ row, node }) => {
    const next = runsOn(g, node);
    return next.length > 0 ? { ...row, next } : { ...row, none: `No executor runs on ${row.name}` };
  });
  const starts = useRows(g, fn, "start", "invoke").map(({ row, node }) => {
    const next = stepsOf(g, node);
    if (next.length > 0) return { ...row, next };
    if (node.attrs?.analyzed === false) return { ...row, none: "Not analyzed" };
    return partlyKnown(node) ? row : { ...row, none: "Reads and writes no table" };
  });
  const jobTriggers = workflowsRunning(g, fn).flatMap((workflow) =>
    edgesIn(g, workflow.id, "trigger").filter((edge) => onJobEvents(g.nodes.get(edge.from))),
  );
  const after = [...uniqueFrom([...edgesIn(g, fn.id, "trigger"), ...jobTriggers]).values()].flatMap(
    (edge): FnRow[] => {
      const executor = g.nodes.get(edge.from);
      if (!executor) return [];
      const source = sourceText(executor.source);
      const operation = executor.attrs?.operation;
      const jobEvents = onJobEvents(executor)
        ? `on job ${eventsOf(executor).join(", ")} of ${listOfWorkflows(g, executor)}`
        : undefined;
      const note = [
        typeof operation === "string" ? `Executor · ${operation}` : undefined,
        jobEvents,
      ]
        .filter((part) => part !== undefined)
        .join(" · ");
      return [
        {
          kind: executor.kind,
          name: executor.name,
          ...(note !== "" && { note }),
          ...(source !== undefined && { source }),
          fn: executor.id,
          next: [],
        },
      ];
    },
  );
  const by = startedBy(g, fn);
  const sections: FnSection[] = [
    { title: "Runs when", rows: by },
    { title: "Reads", rows: reads },
    { title: "Writes", rows: writes },
    { title: "Starts", rows: starts },
    { title: "Runs after it", rows: after },
  ].filter((section) => section.rows.length > 0);
  const missing = [
    reads.length === 0 && "reads no table",
    writes.length === 0 && "writes no table",
    starts.length === 0 && "starts nothing",
  ].filter((part) => part !== false);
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
    sections,
    missing: partlyKnown(fn) ? [] : missing,
    untraced: untracedOf([fn]),
  };
}

/**
 * The jobs a workflow runs: its main job and every job reached from it by start edges, so a job
 * that several workflows share is listed under each of them, not only under its parent.
 * @param g - Graph index
 * @param workflow - Workflow node
 * @returns Those jobs, the main job first
 */
function jobsOf(g: GraphIndex, workflow: GraphNode): GraphNode[] {
  const main = mainJobOf(g, workflow);
  if (!main) return [];
  const jobs = [main];
  const seen = new Set([main.id]);
  for (const job of jobs) {
    for (const edge of edgesOut(g, job.id, "start")) {
      const next = g.nodes.get(edge.to);
      if (next?.kind !== "workflowJob" || seen.has(next.id)) continue;
      seen.add(next.id);
      jobs.push(next);
    }
  }
  return jobs;
}

/**
 * The workflows that can run a job: those whose main job reaches it through the jobs it starts.
 * A job's `parent` names only the first workflow that reaches it.
 * @param g - Graph index
 * @param job - Workflow job, or any other function, which no workflow runs
 * @returns The workflows, in graph order
 */
function workflowsRunning(g: GraphIndex, job: GraphNode): GraphNode[] {
  if (job.kind !== "workflowJob") return [];
  return nodesOfKind(g, "workflow").filter((workflow) =>
    jobsOf(g, workflow).some((candidate) => candidate.id === job.id),
  );
}

function listOfWorkflows(g: GraphIndex, executor: GraphNode): string {
  const names = edgesOut(g, executor.id, "trigger").flatMap(
    (edge) => g.nodes.get(edge.to)?.name ?? [],
  );
  return names.length > 0 ? names.join(", ") : "the workflow";
}

function onJobEvents(executor: GraphNode | undefined): boolean {
  const detail = executor?.attrs?.triggerDetail;
  return typeof detail === "string" && detail.includes(".job_execution.");
}

/**
 * Whether what a function uses is only partly known: its code was not analyzed or does not run
 * in a function (a GraphQL or webhook operation), or some references could not be followed.
 * Then the absence of an edge says nothing.
 * @param fn - Function node
 * @returns True when "reads no table" and the like cannot be claimed
 */
function partlyKnown(fn: GraphNode): boolean {
  return (
    fn.attrs?.analyzed === false || fn.attrs?.runsCode === false || (fn.unresolved?.length ?? 0) > 0
  );
}

/**
 * Derive the Data flow screen listed by function: the resolvers, executors and workflow jobs,
 * and for the chosen one what starts it, what it reads and writes, and what it starts.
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
