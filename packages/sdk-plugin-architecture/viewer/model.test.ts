import { describe, expect, test } from "vitest";
import { EXECUTORS_CARD, WORKFLOWS_CARD } from "./graph";
import { buildView, type CardView, type View } from "./model";
import { fixtureGraph } from "./model.fixture";
import type { GraphNode } from "@tailor-platform/sdk/cli";

function card(view: View, id: string): CardView {
  const found = view.columns
    .flatMap((column) => column.cards)
    .find((candidate) => candidate.id === id);
  if (!found) throw new Error(`card ${id} not found`);
  return found;
}

const workflowNodes: GraphNode[] = [
  { id: "workflow:fulfil", kind: "workflow", name: "fulfil" },
  { id: "workflowJob:pack", kind: "workflowJob", name: "pack", parent: "workflow:fulfil" },
  { id: "workflowJob:ship", kind: "workflowJob", name: "ship", parent: "workflow:fulfil" },
  { id: "workflowJob:orphan", kind: "workflowJob", name: "orphan" },
];

describe("buildView", () => {
  test("shows one card per service in four columns, with executors as one card", () => {
    const view = buildView(fixtureGraph());
    expect(view.app).toBe("shop");
    expect(view.columns.map((column) => column.title)).toEqual([
      "Entry & API",
      "Auth",
      "Logic",
      "Data & secrets",
    ]);
    expect(view.columns.map((column) => column.cards.map((c) => c.id))).toEqual([
      ["application:shop"],
      ["auth:main-auth"],
      ["resolverNamespace:orders", EXECUTORS_CARD],
      ["tailordb:main", "secretVault:payments"],
    ]);
    expect(view.kinds).toEqual([
      "application",
      "auth",
      "resolverNamespace",
      "executor",
      "tailordb",
      "secretVault",
    ]);
  });

  test("each card says what the service holds", () => {
    const view = buildView(fixtureGraph());
    expect(
      Object.fromEntries(
        view.columns.flatMap((column) => column.cards.map((c) => [c.title, c.meta])),
      ),
    ).toEqual({
      shop: "3 subgraphs",
      "main-auth": "1 client · 1 machine user",
      orders: "3 resolvers",
      Executors: "1 · 1 on table changes",
      main: "3 tables",
      payments: "1 secret",
    });
  });

  test("executors count only record triggers on tables as table changes", () => {
    const view = buildView(
      fixtureGraph({
        nodes: [
          {
            id: "executor:nightly",
            kind: "executor",
            name: "nightly",
            attrs: { trigger: "schedule", triggerDetail: "0 0 * * *" },
          },
        ],
      }),
    );
    expect(card(view, EXECUTORS_CARD)).toMatchObject({
      kind: "executor",
      title: "Executors",
      meta: "2 · 1 on table changes",
    });
  });

  test("workflows and all jobs, with or without a workflow, are one card", () => {
    const view = buildView(fixtureGraph({ nodes: workflowNodes }));
    expect(view.columns[2]?.cards.map((c) => c.id)).toEqual([
      "resolverNamespace:orders",
      EXECUTORS_CARD,
      WORKFLOWS_CARD,
    ]);
    expect(card(view, WORKFLOWS_CARD)).toMatchObject({
      kind: "workflow",
      title: "Workflows",
      meta: "1 · 3 jobs",
    });
  });

  test("lines join services: one per pair, solid when any is declared in config", () => {
    const view = buildView(
      fixtureGraph({
        nodes: workflowNodes,
        edges: [
          {
            from: "resolver:orders/createOrder",
            to: "workflow:fulfil",
            relation: "start",
            origin: "code",
          },
          {
            from: "workflowJob:orphan",
            to: "tailordbType:main/Order",
            relation: "read",
            origin: "code",
          },
          { from: "workflowJob:pack", to: "workflowJob:ship", relation: "start", origin: "code" },
        ],
      }),
    );
    expect(
      view.edges
        .map(({ from, to, style }) => ({ from, to, style }))
        .toSorted((a, b) => (a.from + a.to < b.from + b.to ? -1 : 1)),
    ).toEqual([
      { from: "application:shop", to: "auth:main-auth", style: "solid" },
      { from: "application:shop", to: "resolverNamespace:orders", style: "solid" },
      { from: "application:shop", to: "tailordb:main", style: "solid" },
      { from: "auth:main-auth", to: "tailordb:main", style: "solid" },
      { from: EXECUTORS_CARD, to: "tailordb:main", style: "solid" },
      { from: "resolverNamespace:orders", to: "auth:main-auth", style: "solid" },
      { from: "resolverNamespace:orders", to: "secretVault:payments", style: "dashed" },
      { from: "resolverNamespace:orders", to: "tailordb:main", style: "dashed" },
      { from: "resolverNamespace:orders", to: WORKFLOWS_CARD, style: "dashed" },
      { from: WORKFLOWS_CARD, to: "tailordb:main", style: "dashed" },
    ]);
  });

  test("each line lists the relations behind it, writes first, with where they were found", () => {
    const view = buildView(
      fixtureGraph({
        edges: [
          {
            from: "resolver:orders/createOrder",
            to: "tailordbType:main/AuditLog",
            relation: "write",
            origin: "code",
            source: { file: "../resolvers/create-order.ts", line: 31 },
          },
        ],
      }),
    );
    const line = view.edges.find(
      (edge) => edge.from === "resolverNamespace:orders" && edge.to === "tailordb:main",
    );
    expect(line?.lines.map((l) => [l.who.name, l.verb, l.what.name, l.source])).toEqual([
      ["createOrder", "writes", "AuditLog", "resolvers/create-order.ts:31"],
      ["createOrder", "writes", "Order", undefined],
      ["createOrder", "reads", "Customer", undefined],
      ["createOrder", "reads", "Order", undefined],
      ["getCustomer", "reads", "Customer", undefined],
      ["listOrders", "reads", "Order", undefined],
    ]);
  });

  test("a trigger says which events of the table run the executor", () => {
    const view = buildView(fixtureGraph());
    const line = view.edges.find((edge) => edge.from === EXECUTORS_CARD);
    expect(line?.lines.map((l) => [l.who.name, l.verb, l.what.name, l.source])).toEqual([
      ["order-audit", "writes", "AuditLog", undefined],
      ["order-audit", "runs on create of", "Order", "executors/order-audit.ts"],
    ]);
  });

  test("a workflow trigger says which events of the workflow run the executor", () => {
    const view = buildView(
      fixtureGraph({
        nodes: [
          ...workflowNodes,
          {
            id: "executor:notify",
            kind: "executor",
            name: "notify",
            attrs: {
              trigger: "workflow",
              triggerDetail:
                "workflow.workflow_execution.failed,workflow.workflow_execution.job_execution.wait_started",
            },
          },
        ],
        edges: [
          { from: "executor:notify", to: "workflow:fulfil", relation: "trigger", origin: "config" },
        ],
      }),
    );
    const lines = view.edges.flatMap((edge) => edge.lines);
    expect(lines.find((l) => l.who.name === "notify")).toMatchObject({
      verb: "runs on failed, wait started of",
      what: { name: "fulfil" },
    });
  });

  test("an empty graph yields four empty columns and no lines", () => {
    const view = buildView({ version: 1, app: { name: "empty" }, nodes: [], edges: [] });
    expect(view.columns.map((column) => column.cards)).toEqual([[], [], [], []]);
    expect(view.edges).toEqual([]);
    expect(view.kinds).toEqual([]);
  });

  test("a service defined outside this project says so and has no findings or Data flow link", () => {
    const view = buildView(
      fixtureGraph({
        nodes: [
          { id: "tailordb:shared", kind: "tailordb", name: "shared", attrs: { external: true } },
          {
            id: "resolverNamespace:partners",
            kind: "resolverNamespace",
            name: "partners",
            attrs: { external: true },
          },
        ],
      }),
      "/data-flow",
    );
    expect(card(view, "tailordb:shared")).toMatchObject({
      meta: "TailorDB · external",
      undeclared: [],
      untraced: [],
    });
    expect(card(view, "tailordb:shared")).not.toHaveProperty("href");
    expect(card(view, "resolverNamespace:partners")).not.toHaveProperty("href");
  });

  test("a card lists what its code uses undeclared, and the lines the analysis could not follow", () => {
    const view = buildView(
      fixtureGraph({
        nodes: [
          ...workflowNodes.map((node) =>
            node.id === "workflowJob:orphan"
              ? { ...node, attrs: { analyzed: false } as GraphNode["attrs"] }
              : node,
          ),
          {
            id: "resolver:orders/listOrders",
            kind: "resolver",
            name: "listOrders",
            parent: "resolverNamespace:orders",
            unresolved: [
              { file: "../shared/lookup.ts", line: 3 },
              { file: "../shared/lookup.ts", line: 3 },
            ],
          },
          {
            id: "resolver:orders/getOrder",
            kind: "resolver",
            name: "getOrder",
            parent: "resolverNamespace:orders",
            unresolved: [{ file: "../shared/lookup.ts", line: 3 }],
          },
          {
            id: "secretVault:payments",
            kind: "secretVault",
            name: "payments",
            attrs: { declared: false },
          },
          {
            id: "secret:payments/api-key",
            kind: "secret",
            name: "api-key",
            parent: "secretVault:payments",
            attrs: { declared: false },
          },
        ],
      }),
    );
    expect(card(view, "resolverNamespace:orders")).toMatchObject({
      undeclared: [],
      untraced: [{ source: "shared/lookup.ts:3", functions: 2, reason: "name" }],
    });
    expect(card(view, "secretVault:payments")).toMatchObject({
      undeclared: ["payments/api-key"],
      untraced: [],
    });
    expect(card(view, WORKFLOWS_CARD).untraced).toEqual([
      expect.objectContaining({ reason: "notAnalyzed", functions: 1 }),
    ]);
    expect(card(view, "tailordb:main")).toMatchObject({ undeclared: [], untraced: [] });
    expect(card(view, EXECUTORS_CARD)).toMatchObject({ undeclared: [], untraced: [] });
  });

  test("two jobs in one file that were not analyzed count as two", () => {
    const view = buildView(
      fixtureGraph({
        nodes: [
          { id: "workflow:fulfil", kind: "workflow", name: "fulfil" },
          ...["pack", "ship"].map((name): GraphNode => ({
            id: `workflowJob:${name}`,
            kind: "workflowJob",
            name,
            parent: "workflow:fulfil",
            source: { file: "workflows/fulfil.ts" },
            attrs: { analyzed: false },
          })),
        ],
      }),
    );
    expect(card(view, WORKFLOWS_CARD).untraced).toHaveLength(2);
  });

  test("two files that read the same once shortened stay apart", () => {
    const view = buildView(
      fixtureGraph({
        nodes: [
          {
            id: "resolver:orders/listOrders",
            kind: "resolver",
            name: "listOrders",
            parent: "resolverNamespace:orders",
            unresolved: [
              { file: "shared/lookup.ts", line: 3 },
              { file: "../shared/lookup.ts", line: 3 },
            ],
          },
        ],
      }),
    );
    expect(card(view, "resolverNamespace:orders").untraced).toEqual([
      { source: "shared/lookup.ts:3", functions: 1, reason: "name" },
      { source: "shared/lookup.ts:3", functions: 1, reason: "name" },
    ]);
  });

  test("inside Studio, function cards link to their functions in Data flow and TailorDB cards to all their tables", () => {
    const view = buildView(fixtureGraph({ nodes: workflowNodes }), "/data-flow");
    const links = Object.fromEntries(
      view.columns.flatMap((column) => column.cards.map((c) => [c.id, [c.href, c.target]])),
    );
    expect(links).toEqual({
      "application:shop": [undefined, undefined],
      "auth:main-auth": [undefined, undefined],
      "resolverNamespace:orders": [
        "/data-flow#by=function&scope=resolverNamespace%3Aorders",
        "_top",
      ],
      [EXECUTORS_CARD]: ["/data-flow#by=function&scope=executors", "_top"],
      [WORKFLOWS_CARD]: ["/data-flow#by=function&scope=workflows", "_top"],
      "tailordb:main": ["/data-flow#scope=tailordb%3Amain&all=1", "_top"],
      "secretVault:payments": [undefined, undefined],
    });
    expect(
      buildView(fixtureGraph())
        .columns.flatMap((column) => column.cards)
        .every((c) => c.href === undefined),
    ).toBe(true);
  });

  test("in a page that also shows Data flow, cards link within the page", () => {
    const card = buildView(fixtureGraph(), "")
      .columns.flatMap((column) => column.cards)
      .find((c) => c.id === "tailordb:main");
    expect(card).toMatchObject({ href: "#scope=tailordb%3Amain&all=1" });
    expect(card).not.toHaveProperty("target");
  });
});
