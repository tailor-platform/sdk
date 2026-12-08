import {
  buildPanel,
  cardFact,
  childrenOf,
  count,
  crumbOf,
  edgesOut,
  FUNCTION_KINDS,
  indexGraph,
  isFlagged,
  kindLabel,
  marksBy,
  nodesOfKind,
  readersOfSecret,
  type GraphIndex,
  type Mark,
  type Selection,
} from "./panel";
import type { AppGraph, GraphNode, NodeKind, Relation } from "@tailor-platform/sdk/cli";

export type Family = "wiring" | "trigger" | "data";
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
export interface ViewState {
  selected?: string;
  expanded: ReadonlySet<string>;
  hiddenFamilies: ReadonlySet<Family>;
  query: string;
  /** ERD viewer a type links to, when the host provides one. */
  erdHref?: string;
}

export interface RowView {
  id: string;
  label: string;
  summary?: string;
  mark?: Mark;
  selected: boolean;
  dimmed: boolean;
  flagged: boolean;
  selectable: boolean;
}
export interface CardView {
  id: string;
  kind: CardKind;
  title: string;
  fact?: string;
  related?: number;
  rows: RowView[];
  more?: { hidden: number; expanded: boolean };
  selected: boolean;
  dimmed: boolean;
  flagged: boolean;
}
export interface EdgeView {
  from: string;
  to: string;
  fromRow?: string;
  toRow?: string;
  style: "solid" | "dashed";
  active: boolean;
  dimmed: boolean;
}
export interface PanelItem {
  id?: string;
  label: string;
  note?: string;
  mark?: Mark;
}
export interface PanelView {
  crumb: string;
  kind?: NodeKind;
  title: string;
  path?: string;
  attributes: [label: string, value: string][];
  sections: { title: string; count: number; items: PanelItem[]; empty?: string }[];
  notices: { tone: "ok" | "warn" | "info"; title: string; body: string }[];
  links: { label: string; href: string }[];
}
export interface View {
  app: string;
  columns: { title: string; cards: CardView[] }[];
  edges: EdgeView[];
  panel: PanelView;
  families: { id: Family; label: string; count: number; hidden: boolean }[];
  results: { id: string; label: string; kind: NodeKind; crumb: string }[];
}

const COLUMNS: { title: string; kinds: CardKind[] }[] = [
  { title: "Entry & API", kinds: ["staticWebsite", "application", "aiGateway"] },
  { title: "Auth", kinds: ["auth", "idp"] },
  { title: "Logic", kinds: ["resolverNamespace", "executor", "workflow"] },
  { title: "Data & secrets", kinds: ["tailordb", "secretVault"] },
];

const CARD_KINDS = new Set<NodeKind>(COLUMNS.flatMap((column) => column.kinds));

const FAMILIES: { id: Family; label: string }[] = [
  { id: "wiring", label: "Wiring" },
  { id: "trigger", label: "Triggers" },
  { id: "data", label: "Data access" },
];

const FAMILY_OF: Record<Relation, Family> = {
  expose: "wiring",
  auth: "wiring",
  idProvider: "wiring",
  userProfile: "wiring",
  origin: "wiring",
  trigger: "trigger",
  invoke: "trigger",
  start: "trigger",
  read: "data",
  write: "data",
  readSecret: "data",
};

const UNASSIGNED_JOBS = "workflowJobs:unassigned";
const ROW_LIMIT = 20;
const RESULT_LIMIT = 8;
const SEARCHABLE_KINDS = new Set<NodeKind>([...CARD_KINDS, ...FUNCTION_KINDS, "tailordbType"]);

interface CardSource {
  id: string;
  kind: CardKind;
  title: string;
  node?: GraphNode;
  fact?: string;
  rows: { node: GraphNode; summary?: string }[];
  /** Rows shown without a selection or `Show all`; the rest are folded into `more`. */
  limit: number;
}

interface Anchor {
  card: string;
  row?: string;
}

/**
 * The family an edge belongs to, which decides the line toggle it falls under.
 * @param relation - Edge relation
 * @returns Line family
 */
export function familyOf(relation: Relation): Family {
  return FAMILY_OF[relation];
}

function select(g: GraphIndex, id: string | undefined): Selection | undefined {
  const node = id === undefined ? undefined : g.nodes.get(id);
  if (!node) return undefined;
  const parent = node.parent === undefined ? undefined : g.nodes.get(node.parent);
  const focus = node.kind === "secret" && parent ? parent : node;
  const members = [focus, ...(focus.kind === "secretVault" ? childrenOf(g, focus.id) : [])];
  const edges = new Set(
    members.flatMap((member) => [
      ...(g.outgoing.get(member.id) ?? []),
      ...(g.incoming.get(member.id) ?? []),
    ]),
  );
  const related = new Set([node.id, ...members.map((member) => member.id)]);
  for (const edge of edges) {
    related.add(edge.from);
    related.add(edge.to);
  }
  const marks: Map<string, Mark> =
    focus.kind === "tailordbType"
      ? marksBy([...edges], (edge) => edge.from)
      : FUNCTION_KINDS.has(focus.kind)
        ? marksBy(
            [...edges].filter((edge) => edge.from === focus.id),
            (edge) => edge.to,
          )
        : new Map();
  return { node, focus, related, edges, marks };
}

function typeSummary(g: GraphIndex, type: GraphNode): string {
  const marks = [...marksBy(g.incoming.get(type.id) ?? [], (edge) => edge.from).values()];
  const readers = marks.filter((mark) => mark !== "W").length;
  const writers = marks.filter((mark) => mark !== "R").length;
  return `R ${readers} · W ${writers}`;
}

function rowsOf(g: GraphIndex, node: GraphNode): CardSource["rows"] {
  const labelled = (kind: NodeKind) =>
    childrenOf(g, node.id, kind).map((child) => ({ node: child, summary: kindLabel(kind) }));
  switch (node.kind) {
    case "auth":
      return [
        ...labelled("oauth2Client"),
        ...labelled("machineUser"),
        ...labelled("authHook"),
        ...edgesOut(g, node.id, "userProfile")
          .flatMap((edge) => g.nodes.get(edge.to) ?? [])
          .map((type) => ({ node: type, summary: "User profile" })),
      ];
    case "resolverNamespace":
      return childrenOf(g, node.id, "resolver").map((resolver) => ({
        node: resolver,
        summary:
          typeof resolver.attrs?.operation === "string" ? resolver.attrs.operation : undefined,
      }));
    case "workflow":
      return childrenOf(g, node.id, "workflowJob").map((job) => ({ node: job }));
    case "tailordb":
      return childrenOf(g, node.id, "tailordbType").map((type) => ({
        node: type,
        summary: typeSummary(g, type),
      }));
    case "secretVault":
      return childrenOf(g, node.id, "secret").map((secret) => ({
        node: secret,
        summary: count(readersOfSecret(g, secret.id).length, "reader"),
      }));
    default:
      return [];
  }
}

function limitOf(kind: CardKind): number {
  if (kind === "resolverNamespace") return 0;
  if (kind === "tailordb" || kind === "workflow") return ROW_LIMIT;
  return Number.POSITIVE_INFINITY;
}

function cardSources(g: GraphIndex): { title: string; cards: CardSource[] }[] {
  const unassigned = nodesOfKind(g, "workflowJob").filter(
    (job) => job.parent === undefined || !g.nodes.has(job.parent),
  );
  return COLUMNS.map(({ title, kinds }) => ({
    title,
    cards: kinds.flatMap((kind) => {
      const cards: CardSource[] = nodesOfKind(g, kind).map((node) => ({
        id: node.id,
        kind,
        title: node.name,
        node,
        fact: cardFact(g, node),
        rows: rowsOf(g, node),
        limit: limitOf(kind),
      }));
      if (kind === "workflow" && unassigned.length > 0) {
        cards.push({
          id: UNASSIGNED_JOBS,
          kind,
          title: "Other jobs",
          fact: count(unassigned.length, "job"),
          rows: unassigned.map((job) => ({ node: job })),
          limit: ROW_LIMIT,
        });
      }
      return cards;
    }),
  }));
}

function cardView(source: CardSource, g: GraphIndex, state: ViewState, sel?: Selection): CardView {
  const expanded = state.expanded.has(source.id);
  const focusCard = sel?.focus.id === source.id;
  const rows = source.rows
    .filter(({ node }, index) => expanded || index < source.limit || sel?.related.has(node.id))
    .map(({ node, summary }): RowView => {
      const mark = source.kind === "auth" ? undefined : sel?.marks.get(node.id);
      return {
        id: node.id,
        label: node.name,
        ...(summary !== undefined && { summary }),
        ...(mark !== undefined && { mark }),
        selected: sel?.node.id === node.id,
        dimmed: sel !== undefined && !focusCard && !sel.related.has(node.id),
        flagged: isFlagged(node),
        selectable: true,
      };
    });
  const hidden = source.rows.length - rows.length;
  const related = sel
    ? source.rows.filter(({ node }) => node.id !== sel.node.id && sel.related.has(node.id)).length
    : 0;
  return {
    id: source.id,
    kind: source.kind,
    title: source.title,
    ...(source.fact !== undefined && { fact: source.fact }),
    ...(related > 0 && { related }),
    rows,
    ...(source.rows.length > source.limit &&
      (expanded || hidden > 0) && { more: { hidden, expanded } }),
    selected: sel?.node.id === source.id,
    dimmed:
      sel !== undefined &&
      !focusCard &&
      !sel.related.has(source.id) &&
      rows.every((row) => row.dimmed),
    flagged:
      (source.node !== undefined && isFlagged(source.node)) ||
      source.rows.some(({ node }) => isFlagged(node)),
  };
}

function cardIdOf(g: GraphIndex, node: GraphNode): string | undefined {
  if (CARD_KINDS.has(node.kind)) return node.id;
  const parent = node.parent === undefined ? undefined : g.nodes.get(node.parent);
  if (parent && CARD_KINDS.has(parent.kind)) return parent.id;
  return node.kind === "workflowJob" && !parent ? UNASSIGNED_JOBS : undefined;
}

function edgeViews(
  g: GraphIndex,
  cards: CardView[],
  state: ViewState,
  sel: Selection | undefined,
): { edges: EdgeView[]; counts: Map<Family, number> } {
  const cardKinds = new Map(cards.map((card) => [card.id, card.kind]));
  const visibleRows = new Map(
    cards.map((card) => [card.id, new Set(card.rows.map((row) => row.id))]),
  );
  const anchorOf = (id: string): Anchor | undefined => {
    const node = g.nodes.get(id);
    const card = node && cardIdOf(g, node);
    if (card === undefined || !cardKinds.has(card)) return undefined;
    return card !== id && visibleRows.get(card)?.has(id) ? { card, row: id } : { card };
  };

  const keysByFamily = new Map<Family, Set<string>>(FAMILIES.map(({ id }) => [id, new Set()]));
  const merged = new Map<string, EdgeView>();
  for (const edge of g.edges) {
    let from = anchorOf(edge.from);
    let to = anchorOf(edge.to);
    if (!from || !to) continue;
    const family = familyOf(edge.relation);
    if (
      !sel &&
      family === "data" &&
      cardKinds.get(from.card) === "resolverNamespace" &&
      cardKinds.get(to.card) === "tailordb"
    ) {
      from = { card: from.card };
      to = { card: to.card };
    }
    if (from.card === to.card && from.row === to.row) continue;
    const endpoints = JSON.stringify([from.card, from.row, to.card, to.row]);
    keysByFamily.get(family)?.add(endpoints);
    if (state.hiddenFamilies.has(family)) continue;
    const key = JSON.stringify([family, endpoints]);
    const style = edge.origin === "config" ? "solid" : "dashed";
    const active = sel?.edges.has(edge) ?? false;
    const existing = merged.get(key);
    if (existing) {
      if (style === "solid") existing.style = style;
      existing.active ||= active;
      continue;
    }
    merged.set(key, {
      from: from.card,
      to: to.card,
      ...(from.row !== undefined && { fromRow: from.row }),
      ...(to.row !== undefined && { toRow: to.row }),
      style,
      active,
      dimmed: false,
    });
  }
  const edges = [...merged.values()].map((edge) => ({
    ...edge,
    dimmed: sel !== undefined && !edge.active,
  }));
  return {
    edges,
    counts: new Map([...keysByFamily].map(([family, keys]) => [family, keys.size])),
  };
}

function search(g: GraphIndex, query: string): View["results"] {
  const needle = query.trim().toLowerCase();
  if (needle === "") return [];
  return [...g.nodes.values()]
    .filter((node) => SEARCHABLE_KINDS.has(node.kind) && node.name.toLowerCase().includes(needle))
    .map((node) => ({ node, prefix: node.name.toLowerCase().startsWith(needle) ? 0 : 1 }))
    .toSorted(
      (a, b) =>
        a.prefix - b.prefix ||
        a.node.name.localeCompare(b.node.name) ||
        a.node.id.localeCompare(b.node.id),
    )
    .slice(0, RESULT_LIMIT)
    .map(({ node }) => ({
      id: node.id,
      label: node.name,
      kind: node.kind,
      crumb: crumbOf(g, node),
    }));
}

/**
 * The id of the selected card or row in a view, if any.
 * @param view - View derived by `buildView`
 * @returns The selected card's or row's id
 */
export function selectedIdOf(view: View): string | undefined {
  for (const card of view.columns.flatMap((column) => column.cards)) {
    if (card.selected) return card.id;
    const row = card.rows.find((candidate) => candidate.selected);
    if (row) return row.id;
  }
  return undefined;
}

/**
 * Derive everything the architecture screen shows from a graph and the UI state.
 * @param graph - Application graph
 * @param state - Selection, expanded cards, hidden line families, search query and ERD link
 * @returns The view to render
 */
export function buildView(graph: AppGraph, state: ViewState): View {
  const g = indexGraph(graph);
  const sel = select(g, state.selected);
  const columns = cardSources(g).map(({ title, cards }) => ({
    title,
    cards: cards.map((source) => cardView(source, g, state, sel)),
  }));
  const { edges, counts } = edgeViews(
    g,
    columns.flatMap((column) => column.cards),
    state,
    sel,
  );
  return {
    app: graph.app.name,
    columns,
    edges,
    panel: buildPanel(g, sel, state.erdHref),
    families: FAMILIES.map(({ id, label }) => ({
      id,
      label,
      count: counts.get(id) ?? 0,
      hidden: state.hiddenFamilies.has(id),
    })),
    results: search(g, state.query),
  };
}
