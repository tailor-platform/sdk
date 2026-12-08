import type { PanelItem, PanelView } from "./model";
import type { AppGraph, GraphEdge, GraphNode, NodeKind } from "@tailor-platform/sdk/cli";

export type Mark = "R" | "W" | "RW";

export interface GraphIndex {
  app: string;
  nodes: Map<string, GraphNode>;
  children: Map<string, GraphNode[]>;
  outgoing: Map<string, GraphEdge[]>;
  incoming: Map<string, GraphEdge[]>;
  edges: GraphEdge[];
}

export interface Selection {
  node: GraphNode;
  /** The node whose relations are highlighted: a secret's vault, otherwise the node itself. */
  focus: GraphNode;
  related: Set<string>;
  edges: Set<GraphEdge>;
  marks: Map<string, Mark>;
}

export const KIND_LABELS: Record<NodeKind, string> = {
  staticWebsite: "Static Website",
  application: "Application",
  aiGateway: "AI Gateway",
  auth: "Auth",
  idp: "IdP",
  resolverNamespace: "Resolver",
  executor: "Executor",
  workflow: "Workflow",
  tailordb: "TailorDB",
  secretVault: "Secret Vault",
  tailordbType: "Table",
  resolver: "Resolver",
  workflowJob: "Job",
  secret: "Secret",
  oauth2Client: "OAuth2 client",
  machineUser: "Machine user",
  authHook: "Hook",
};

const CRUMB_UNDER_PARENT = new Set<NodeKind>([
  "tailordbType",
  "resolver",
  "workflowJob",
  "authHook",
  "secret",
]);

export const FUNCTION_KINDS = new Set<NodeKind>([
  "resolver",
  "executor",
  "workflowJob",
  "authHook",
]);

const OVERVIEW_KINDS: NodeKind[] = [
  "staticWebsite",
  "application",
  "aiGateway",
  "auth",
  "idp",
  "resolver",
  "executor",
  "workflow",
  "workflowJob",
  "tailordb",
  "tailordbType",
  "secretVault",
];

const EXECUTOR_RUNS: Record<string, string> = {
  function: "A function",
  jobFunction: "A job function",
  graphql: "A GraphQL operation",
  webhook: "A webhook",
  workflow: "A workflow",
};

const RELATION_NOTES: Record<GraphEdge["relation"], string> = {
  expose: "Exposes",
  auth: "Authenticates with",
  idProvider: "Identity provider",
  userProfile: "User profile",
  origin: "Allowed origin",
  trigger: "Triggered by",
  invoke: "Invokes",
  start: "Starts",
  read: "Reads",
  write: "Writes",
  readSecret: "Reads secret",
};

const NONE_FOUND = "None found.";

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
  return { app: graph.app.name, nodes, children, outgoing, incoming, edges };
}

export function kindLabel(kind: NodeKind): string {
  return KIND_LABELS[kind];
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

function edgesIn(g: GraphIndex, id: string, ...relations: GraphEdge["relation"][]): GraphEdge[] {
  return (g.incoming.get(id) ?? []).filter((edge) => relations.includes(edge.relation));
}

/**
 * Combine read and write edges into marks keyed by one of their endpoints.
 * @param edges - Edges of any relation; only `read` and `write` count
 * @param key - Picks the endpoint that receives the mark
 * @returns Marks by node id
 */
export function marksBy(edges: GraphEdge[], key: (edge: GraphEdge) => string): Map<string, Mark> {
  const marks = new Map<string, Mark>();
  for (const edge of edges) {
    if (edge.relation !== "read" && edge.relation !== "write") continue;
    const mark = edge.relation === "read" ? "R" : "W";
    const current = marks.get(key(edge));
    marks.set(key(edge), current === undefined || current === mark ? mark : "RW");
  }
  return marks;
}

function notAnalyzed(node: GraphNode): boolean {
  return node.attrs?.analyzed === false;
}

export function isFlagged(node: GraphNode): boolean {
  return (node.unresolved?.length ?? 0) > 0 || node.attrs?.declared === false || notAnalyzed(node);
}

export function readersOfSecret(g: GraphIndex, id: string): string[] {
  return [...new Set(edgesIn(g, id, "readSecret").map((edge) => edge.from))];
}

export function crumbOf(g: GraphIndex, node: GraphNode): string {
  const parent = node.parent === undefined ? undefined : g.nodes.get(node.parent);
  if (CRUMB_UNDER_PARENT.has(node.kind) && parent) {
    return `${kindLabel(parent.kind)} › ${parent.name}`;
  }
  return node.kind === "workflowJob" ? "Workflow job" : kindLabel(node.kind);
}

function directGraphqlAccess(node: GraphNode): boolean {
  const operations = node.attrs?.gqlOperations;
  return typeof operations === "string" && operations !== "";
}

const GQL_OPERATIONS = ["create", "update", "delete", "read"];

function directAccessNotice(g: GraphIndex): PanelView["notices"][number] | undefined {
  const dbs = nodesOfKind(g, "tailordb").filter(directGraphqlAccess);
  if (dbs.length === 0) return undefined;
  const granted = new Set(dbs.flatMap((db) => String(db.attrs?.gqlOperations).split(",")));
  const operations = GQL_OPERATIONS.filter((operation) => granted.has(operation)).join(", ");
  const names = dbs.map((db) => {
    const types = childrenOf(g, db.id, "tailordbType");
    const accessible = types.filter(directGraphqlAccess).length;
    return accessible < types.length
      ? `${db.name} (${accessible} of ${types.length} tables)`
      : db.name;
  });
  const one = dbs.length === 1;
  return {
    tone: "info",
    title: `${names.slice(0, -1).join(", ")}${one ? "" : " and "}${names.at(-1)} ${one ? "allows" : "allow"} direct GraphQL access`,
    body: `Clients can run ${operations} on ${one ? "its" : "their"} tables without going through a function. That access is not shown here.`,
  };
}

function triggerFact(g: GraphIndex, node: GraphNode): string | undefined {
  const detail = node.attrs?.triggerDetail;
  const events =
    typeof detail === "string"
      ? detail
          .split(",")
          .map((event) => event.split(".").at(-1))
          .join(", ")
      : undefined;
  const target = edgesOut(g, node.id, "trigger")
    .map((edge) => g.nodes.get(edge.to)?.name)
    .at(0);
  const on = (...parts: (string | undefined)[]) =>
    `On ${parts.filter((part) => part !== undefined).join(" ")}`;
  switch (node.attrs?.trigger) {
    case "schedule":
      return typeof detail === "string" ? `Schedule · ${detail}` : "Schedule";
    case "incomingWebhook":
      return "Incoming webhook";
    case "record":
    case "workflow":
      return on(target, events);
    case "resolver":
      return on(target, "executed");
    case "idp":
      return on("IdP user", events);
    case "auth":
      return on("access token", events);
    default:
      return undefined;
  }
}

/**
 * The one fact a card shows about its resource.
 * @param g - Graph index
 * @param node - A node shown as a card
 * @returns The fact, or undefined when the resource has none
 */
export function cardFact(g: GraphIndex, node: GraphNode): string | undefined {
  if (node.attrs?.external === true) return "external";
  switch (node.kind) {
    case "application":
      return count(edgesOut(g, node.id, "expose").length, "subgraph");
    case "auth":
      return `${count(childrenOf(g, node.id, "oauth2Client").length, "client")} · ${count(
        childrenOf(g, node.id, "machineUser").length,
        "machine user",
      )}`;
    case "resolverNamespace": {
      const resolvers = childrenOf(g, node.id, "resolver");
      const queries = resolvers.filter((resolver) => resolver.attrs?.operation === "query").length;
      return `${count(resolvers.length, "resolver")} · ${count(queries, "query", "queries")}, ${count(
        resolvers.length - queries,
        "mutation",
      )}`;
    }
    case "executor":
      return triggerFact(g, node);
    case "workflow":
      return count(childrenOf(g, node.id, "workflowJob").length, "job");
    case "tailordb": {
      const types = count(childrenOf(g, node.id, "tailordbType").length, "table");
      return types;
    }
    case "secretVault": {
      const read = childrenOf(g, node.id, "secret").filter(
        (secret) => readersOfSecret(g, secret.id).length > 0,
      );
      return `${count(read.length, "secret")} read`;
    }
    default:
      return undefined;
  }
}

function sourcePath(source: GraphNode["source"]): string | undefined {
  if (!source) return undefined;
  return source.line === undefined ? source.file : `${source.file}:${source.line}`;
}

function itemOf(g: GraphIndex, id: string, extra: Omit<PanelItem, "label" | "id"> = {}): PanelItem {
  const node = g.nodes.get(id);
  return node
    ? { id, label: node.name, note: crumbOf(g, node), ...extra }
    : { id, label: id, ...extra };
}

function byLabel(a: PanelItem, b: PanelItem): number {
  return a.label < b.label ? -1 : a.label > b.label ? 1 : 0;
}

function section(
  title: string,
  items: PanelItem[],
  primary: boolean,
): PanelView["sections"][number] | undefined {
  if (items.length === 0 && !primary) return undefined;
  const sorted = items.toSorted(byLabel);
  return {
    title,
    count: items.length,
    items: sorted,
    ...(items.length === 0 && { empty: NONE_FOUND }),
  };
}

function sections(...list: (PanelView["sections"][number] | undefined)[]): PanelView["sections"] {
  return list.filter((entry) => entry !== undefined);
}

function basePanel(g: GraphIndex, node: GraphNode): PanelView {
  const path = sourcePath(node.source);
  return {
    crumb: crumbOf(g, node),
    kind: node.kind,
    title: node.name,
    ...(path !== undefined && { path }),
    attributes: [],
    sections: [],
    notices: [],
    links: [],
  };
}

function unresolvedFunctions(g: GraphIndex): GraphNode[] {
  return [...g.nodes.values()]
    .filter((node) => FUNCTION_KINDS.has(node.kind) && (node.unresolved?.length ?? 0) > 0)
    .toSorted(byName);
}

function unresolvedTitle(functions: GraphNode[]): string {
  return `${count(functions.length, "function")} ${
    functions.length === 1 ? "has" : "have"
  } references that could not be resolved`;
}

function notAnalyzedFunctions(g: GraphIndex): GraphNode[] {
  return [...g.nodes.values()]
    .filter((node) => FUNCTION_KINDS.has(node.kind) && notAnalyzed(node))
    .toSorted(byName);
}

function notAnalyzedTitle(functions: GraphNode[]): string {
  return `${count(functions.length, "function")} ${
    functions.length === 1 ? "was" : "were"
  } not analyzed`;
}

function notAnalyzedReasons(functions: GraphNode[]): string {
  const lines: string[] = [];
  const jobs = functions.filter((node) => node.kind === "workflowJob");
  const others = functions.filter((node) => node.kind !== "workflowJob");
  const names = (nodes: GraphNode[]) => nodes.map((node) => node.name).join(", ");
  if (jobs.length > 0) {
    lines.push(
      `${
        jobs.length === 1
          ? "No workflow reaches this job, so it is not bundled"
          : "No workflow reaches these jobs, so they are not bundled"
      }: ${names(jobs)}`,
    );
  }
  if (others.length > 0) {
    lines.push(
      `${
        others.length === 1 ? "This function was not bundled" : "These functions were not bundled"
      }: ${names(others)}`,
    );
  }
  return lines.join("\n");
}

function unresolvedNotice(g: GraphIndex, may: string): PanelView["notices"] {
  const notices: PanelView["notices"] = [];
  for (const [functions, title] of [
    [unresolvedFunctions(g), unresolvedTitle],
    [notAnalyzedFunctions(g), notAnalyzedTitle],
  ] as const) {
    if (functions.length === 0) continue;
    notices.push({
      tone: "info",
      title: title(functions),
      body: `They may also ${may}: ${functions.map((node) => node.name).join(", ")}`,
    });
  }
  return notices;
}

function overviewPanel(g: GraphIndex): PanelView {
  const unresolved = unresolvedFunctions(g);
  const unanalyzed = notAnalyzedFunctions(g);
  const notices: PanelView["notices"] = [];
  if (unresolved.length > 0) {
    notices.push({
      tone: "warn",
      title: unresolvedTitle(unresolved),
      body: unresolved.map((node) => node.name).join(", "),
    });
  }
  if (unanalyzed.length > 0) {
    notices.push({
      tone: "warn",
      title: notAnalyzedTitle(unanalyzed),
      body: notAnalyzedReasons(unanalyzed),
    });
  }
  if (notices.length === 0) {
    notices.push({ tone: "ok", title: "All table and secret references were resolved", body: "" });
  }
  const accessNotice = directAccessNotice(g);
  if (accessNotice) notices.push(accessNotice);
  return {
    crumb: "Overview",
    title: g.app,
    attributes: OVERVIEW_KINDS.map((kind): [string, string] => [
      kindLabel(kind),
      String(nodesOfKind(g, kind).length),
    ]).filter(([, value]) => value !== "0"),
    sections: [],
    notices,
    links: [],
  };
}

function typePanel(g: GraphIndex, node: GraphNode, erdHref: string | undefined): PanelView {
  const marks = marksBy(edgesIn(g, node.id, "read", "write"), (edge) => edge.from);
  const marked = (accept: (mark: Mark) => boolean) =>
    [...marks].filter(([, mark]) => accept(mark)).map(([id, mark]) => itemOf(g, id, { mark }));
  const db = node.parent === undefined ? undefined : g.nodes.get(node.parent);
  const triggers = [...new Set(edgesIn(g, node.id, "trigger").map((edge) => edge.from))];
  const owners = [...new Set(edgesIn(g, node.id, "userProfile").map((edge) => edge.from))];
  return {
    ...basePanel(g, node),
    attributes: db ? [["Direct GraphQL access", directGraphqlAccess(node) ? "On" : "Off"]] : [],
    sections: sections(
      section(
        "Written by",
        marked((mark) => mark !== "R"),
        true,
      ),
      section(
        "Read by",
        marked((mark) => mark === "R"),
        true,
      ),
      section(
        "Triggers",
        triggers.map((id) => {
          const executor = g.nodes.get(id);
          const fact = executor && triggerFact(g, executor);
          return { ...itemOf(g, id), ...(fact !== undefined && { note: fact }) };
        }),
        false,
      ),
      section(
        "Used as",
        owners.map((id) => ({ ...itemOf(g, id), note: "User profile" })),
        false,
      ),
    ),
    notices: unresolvedNotice(g, "read or write this type"),
    links: erdHref === undefined ? [] : [{ label: "Open in ERD", href: erdHref }],
  };
}

function functionPanel(g: GraphIndex, node: GraphNode): PanelView {
  const marks = marksBy(edgesOut(g, node.id, "read", "write"), (edge) => edge.to);
  const marked = (accept: (mark: Mark) => boolean) =>
    [...marks].filter(([, mark]) => accept(mark)).map(([id, mark]) => itemOf(g, id, { mark }));
  const targets = (...relations: GraphEdge["relation"][]) =>
    [...new Set(edgesOut(g, node.id, ...relations).map((edge) => edge.to))].map((id) =>
      itemOf(g, id),
    );

  const attributes: PanelView["attributes"] = [];
  const operation = node.attrs?.operation;
  if (node.kind === "resolver" && typeof operation === "string") {
    attributes.push(["Operation", operation.charAt(0).toUpperCase() + operation.slice(1)]);
  }
  if (node.kind === "executor") {
    const trigger = triggerFact(g, node);
    if (trigger !== undefined) attributes.push(["Trigger", trigger]);
    const runs = typeof operation === "string" ? EXECUTOR_RUNS[operation] : undefined;
    if (runs !== undefined) attributes.push(["Runs", runs]);
  }
  for (const edge of edgesOut(g, node.id, "auth")) {
    const user = g.nodes.get(edge.to);
    if (user?.kind === "machineUser") attributes.push(["Runs as", `Machine user ${user.name}`]);
  }

  const unresolved = node.unresolved ?? [];
  const notices: PanelView["notices"] = [];
  if (unresolved.length > 0) {
    notices.push({
      tone: "warn",
      title: `${count(unresolved.length, "reference")} could not be resolved`,
      body: unresolved.map((source) => sourcePath(source)).join(", "),
    });
  }
  if (notAnalyzed(node)) {
    notices.push({
      tone: "warn",
      title: "Not analyzed",
      body:
        node.kind === "workflowJob"
          ? "No workflow reaches this job, so it is not bundled and its code was not analyzed."
          : "This function was not bundled, so its code was not analyzed.",
    });
  }
  if (node.kind === "executor" && operation === "graphql") {
    notices.push({
      tone: "info",
      title: "Runs a GraphQL operation",
      body: "Data it reads or writes through GraphQL is not shown.",
    });
  }
  const runsNoCode = node.kind === "executor" && node.attrs?.runsCode === false;
  const scanned = !notAnalyzed(node) && !runsNoCode;
  return {
    ...basePanel(g, node),
    attributes,
    sections: scanned
      ? sections(
          section(
            "Writes",
            marked((mark) => mark !== "R"),
            true,
          ),
          section(
            "Reads",
            marked((mark) => mark === "R"),
            true,
          ),
          section("Secrets", targets("readSecret"), false),
          section("Starts", targets("start", "invoke"), false),
        )
      : sections(runsNoCode ? section("Starts", targets("invoke"), false) : undefined),
    notices,
  };
}

function undeclaredNotice(secrets: GraphNode[]): PanelView["notices"] {
  const undeclared = secrets.filter((secret) => secret.attrs?.declared === false);
  return undeclared.length > 0
    ? [
        {
          tone: "warn",
          title: "Not defined in config",
          body: undeclared.map((secret) => secret.name).join(", "),
        },
      ]
    : [];
}

function vaultPanel(g: GraphIndex, node: GraphNode): PanelView {
  const secrets = childrenOf(g, node.id, "secret");
  const read = secrets
    .map((secret) => ({ secret, readers: readersOfSecret(g, secret.id).length }))
    .filter(({ readers }) => readers > 0);
  const readers = [...new Set(secrets.flatMap((secret) => readersOfSecret(g, secret.id)))];
  return {
    ...basePanel(g, node),
    sections: sections(
      section(
        "Secrets read",
        read.map(({ secret, readers: n }) => ({
          id: secret.id,
          label: secret.name,
          note: count(n, "reader"),
        })),
        false,
      ),
      section(
        "Read by",
        readers.map((id) => itemOf(g, id)),
        false,
      ),
    ),
    notices: [...undeclaredNotice(secrets), ...unresolvedNotice(g, "read this secret vault")],
  };
}

function secretPanel(g: GraphIndex, node: GraphNode): PanelView {
  return {
    ...basePanel(g, node),
    sections: sections(
      section(
        "Read by",
        readersOfSecret(g, node.id).map((id) => itemOf(g, id)),
        false,
      ),
    ),
    notices: [...undeclaredNotice([node]), ...unresolvedNotice(g, "read this secret")],
  };
}

function relationNote(g: GraphIndex, edge: GraphEdge): string {
  return edge.relation === "auth" && g.nodes.get(edge.to)?.kind === "machineUser"
    ? "Runs as"
    : RELATION_NOTES[edge.relation];
}

function neighbours(g: GraphIndex, edges: GraphEdge[], end: "from" | "to"): PanelItem[] {
  const notes = new Map<string, string[]>();
  for (const edge of edges) push(notes, edge[end], relationNote(g, edge));
  return [...notes].map(([id, list]) => ({
    ...itemOf(g, id),
    note: [...new Set(list)].join(", "),
  }));
}

function resourcePanel(g: GraphIndex, node: GraphNode): PanelView {
  const fact = cardFact(g, node);
  return {
    ...basePanel(g, node),
    attributes: [
      ...(fact !== undefined ? [["Summary", fact] as [string, string]] : []),
      ...(node.kind === "tailordb"
        ? [["Direct GraphQL access", directGraphqlAccess(node) ? "On" : "Off"] as [string, string]]
        : []),
    ],
    sections: sections(
      section("Used by", neighbours(g, g.incoming.get(node.id) ?? [], "from"), true),
      section("Uses", neighbours(g, g.outgoing.get(node.id) ?? [], "to"), true),
    ),
    notices:
      node.attrs?.external === true
        ? [
            {
              tone: "info",
              title: "Defined outside this project",
              body: "Its contents are not analyzed.",
            },
          ]
        : [],
  };
}

/**
 * Describe the selection, or the whole application when nothing is selected, for the detail panel.
 * @param g - Graph index
 * @param selection - Current selection
 * @param erdHref - ERD viewer a type links to; without it, types have no ERD link
 * @returns Panel content
 */
export function buildPanel(
  g: GraphIndex,
  selection: Selection | undefined,
  erdHref?: string,
): PanelView {
  if (!selection) return overviewPanel(g);
  const { node } = selection;
  if (node.kind === "tailordbType") return typePanel(g, node, erdHref);
  if (FUNCTION_KINDS.has(node.kind)) return functionPanel(g, node);
  if (node.kind === "secretVault") return vaultPanel(g, node);
  if (node.kind === "secret") return secretPanel(g, node);
  return resourcePanel(g, node);
}
