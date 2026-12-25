import { describe, expect, test } from "vitest";
import {
  ARCHITECTURE_HASH,
  buildFlowView,
  buildFunctionsView,
  DATA_FLOW_HASH,
  flowHash,
  inPageFlowHash,
  navigatedSince,
  parseFlowHash,
  screenOfHash,
  tableKey,
  mainJobOf,
  usageSummary,
  type FlowState,
} from "./flow-model";
import { EXECUTORS_CARD, indexGraph, WORKFLOWS_CARD } from "./graph";
import { fixtureGraph } from "./model.fixture";
import type { GraphEdge, GraphNode } from "@tailor-platform/sdk/cli";

const state = (patch: Partial<FlowState> = {}): FlowState => ({ showAll: false, ...patch });

const unusedTable: GraphNode = {
  id: "tailordbType:main/Archive",
  kind: "tailordbType",
  name: "Archive",
  parent: "tailordb:main",
};

describe("buildFlowView", () => {
  test("lists the tables code uses by default, and every table with showAll", () => {
    const graph = fixtureGraph({ nodes: [unusedTable] });
    const used = buildFlowView(graph, state());
    expect(used.counts).toEqual({ used: 3, all: 4 });
    expect(used.tables.map((row) => row.name)).toEqual(["AuditLog", "Customer", "Order"]);
    const all = buildFlowView(graph, state({ showAll: true }));
    expect(all.tables.map((row) => row.name)).toEqual(["AuditLog", "Customer", "Order", "Archive"]);
  });

  test("a link to a table no code uses lists every table and selects it", () => {
    const view = buildFlowView(
      fixtureGraph({ nodes: [unusedTable] }),
      state({ table: "main/Archive" }),
    );
    expect(view.showAll).toBe(true);
    expect(view.selected?.name).toBe("Archive");
    expect(view.selected?.used).toBe(false);
  });

  test("each row counts its writers, readers and executors", () => {
    const view = buildFlowView(fixtureGraph(), state());
    expect(view.tables.find((row) => row.name === "Order")).toEqual({
      key: "main/Order",
      name: "Order",
      namespace: "main",
      writers: 1,
      readers: 2,
      triggers: 1,
      selected: false,
    });
    expect(usageSummary(view.tables[2]!)).toBe("1 write · 2 reads · 1 on change");
    expect(usageSummary({ ...view.tables[2]!, writers: 0, readers: 0, triggers: 0 })).toBe(
      "Not used by code",
    );
  });

  test("selects the requested table, or the first one listed", () => {
    expect(buildFlowView(fixtureGraph(), state()).selected?.name).toBe("AuditLog");
    expect(buildFlowView(fixtureGraph(), state({ table: "main/Order" })).selected?.name).toBe(
      "Order",
    );
    expect(buildFlowView(fixtureGraph(), state({ table: "main/Gone" })).selected?.name).toBe(
      "AuditLog",
    );
  });

  test("counts functions that touch a table on one shared line once", () => {
    const helper = { file: "../../modules/audit/register.ts", line: 83 };
    const write = (from: string): GraphEdge => ({
      from,
      to: "tailordbType:main/AuditLog",
      relation: "write",
      origin: "code",
      source: helper,
    });
    const graph = fixtureGraph({
      edges: [write("resolver:orders/listOrders"), write("resolver:orders/getCustomer")],
    });
    const view = buildFlowView(graph, state());
    expect(view.tables.find((row) => row.name === "AuditLog")?.writers).toBe(2);
  });

  test("lists the lines in functions the analysis could not follow", () => {
    const graph = fixtureGraph({
      nodes: [
        {
          id: "resolver:orders/listOrders",
          kind: "resolver",
          name: "listOrders",
          parent: "resolverNamespace:orders",
          unresolved: [{ file: "../shared/by-name.ts", line: 9 }],
        },
      ],
    });
    expect(buildFlowView(graph, state()).untraced).toEqual([
      { source: "shared/by-name.ts:9", functions: 1, reason: "name" },
    ]);
  });

  test("lists a table used only as an auth user profile", () => {
    const graph = fixtureGraph({
      nodes: [
        {
          id: "tailordbType:main/Profile",
          kind: "tailordbType",
          name: "Profile",
          parent: "tailordb:main",
        },
      ],
      edges: [
        {
          from: "auth:main-auth",
          to: "tailordbType:main/Profile",
          relation: "userProfile",
          origin: "config",
        },
      ],
    });
    expect(buildFlowView(graph, state()).tables.map((row) => row.name)).toContain("Profile");
  });

  test("links to the ERD only for the namespace the ERD tab draws, the first in config order", () => {
    const graph = fixtureGraph({
      nodes: [
        { id: "tailordb:billing", kind: "tailordb", name: "billing", attrs: { order: 1 } },
        {
          id: "tailordbType:billing/Invoice",
          kind: "tailordbType",
          name: "Invoice",
          parent: "tailordb:billing",
        },
      ],
    });
    const erd = (table: string) =>
      buildFlowView(graph, state({ table, showAll: true, erdHref: "/tailordb-erd" })).selected
        ?.erdHref;
    expect(erd("main/Order")).toBe("/tailordb-erd#table=Order");
    expect(erd("billing/Invoice")).toBeUndefined();
    const billingFirst = fixtureGraph({
      nodes: [
        { id: "tailordb:billing", kind: "tailordb", name: "billing", attrs: { order: 0 } },
        { id: "tailordb:main", kind: "tailordb", name: "main", attrs: { order: 1 } },
        {
          id: "tailordbType:billing/Invoice",
          kind: "tailordbType",
          name: "Invoice",
          parent: "tailordb:billing",
        },
      ],
    });
    const erdOf = (table: string) =>
      buildFlowView(billingFirst, state({ table, showAll: true, erdHref: "/tailordb-erd" }))
        .selected?.erdHref;
    expect(erdOf("main/Order")).toBeUndefined();
    expect(erdOf("billing/Invoice")).toBe("/tailordb-erd#table=Invoice");
  });

  test("links the table to the ERD when the host has one", () => {
    expect(buildFlowView(fixtureGraph(), state()).selected?.erdHref).toBeUndefined();
    expect(
      buildFlowView(fixtureGraph(), state({ table: "main/Order", erdHref: "/tailordb-erd" }))
        .selected?.erdHref,
    ).toBe("/tailordb-erd#table=Order");
  });

  test.each([
    ["tailordb:main", "Tables in main", ["AuditLog", "Customer", "Order"]],
    ["resolverNamespace:orders", "Tables orders resolvers use", ["Customer", "Order"]],
    [EXECUTORS_CARD, "Tables executors use", ["AuditLog", "Order"]],
    [WORKFLOWS_CARD, "Tables workflow jobs use", []],
  ])("narrows the list to the tables %s uses", (scope, label, names) => {
    const view = buildFlowView(fixtureGraph(), state({ scope }));
    expect(view.scope).toEqual({ key: scope, label });
    expect(view.tables.map((row) => row.name)).toEqual(names);
  });

  test("an unknown scope lists every table", () => {
    const view = buildFlowView(fixtureGraph(), state({ scope: "nothing" }));
    expect(view.scope).toBeUndefined();
    expect(view.tables).toHaveLength(3);
  });

  test("a graph without tables selects nothing", () => {
    const view = buildFlowView({ version: 1, app: { name: "x" }, nodes: [], edges: [] }, state());
    expect(view.tables).toEqual([]);
    expect(view.selected).toBeUndefined();
  });

  test.each([
    { gqlOperations: "create,update,delete,read", allowed: ["create", "read", "update", "delete"] },
    { gqlOperations: "read", allowed: ["read"] },
    { gqlOperations: "", allowed: [] },
  ])(
    "lists what GraphQL clients can do with a table given $gqlOperations",
    ({ gqlOperations, allowed }) => {
      const graph = fixtureGraph();
      graph.nodes = graph.nodes.map((node) =>
        node.name === "AuditLog" ? { ...node, attrs: { gqlOperations } } : node,
      );

      const operations = buildFlowView(graph, state({ table: "main/AuditLog" })).selected!.graphql;

      expect(operations.filter((o) => o.allowed).map((o) => o.operation)).toEqual(allowed);
      expect(operations.map((o) => o.operation)).toEqual(["create", "read", "update", "delete"]);
    },
  );
});

describe("tableKey", () => {
  test("drops the kind prefix", () => {
    expect(tableKey("tailordbType:main/Order")).toBe("main/Order");
  });
});

describe("flow hash", () => {
  test("round-trips the table, the scope and the filter", () => {
    const hash = flowHash({ table: "main/Order", scope: "tailordb:main", showAll: true });
    expect(hash).toBe("#table=main%2FOrder&scope=tailordb%3Amain&all=1");
    expect(parseFlowHash(hash)).toEqual({
      table: "main/Order",
      scope: "tailordb:main",
      showAll: true,
    });
  });

  test("round-trips how often each card of the diagram was opened", () => {
    const written = flowHash({
      showAll: false,
      table: "main/Order",
      open: { "to:tailordbType:main/Order": 2, "from:resolver:bill": 1 },
    });
    expect(parseFlowHash(written).open).toEqual({
      "to:tailordbType:main/Order": 2,
      "from:resolver:bill": 1,
    });
  });

  test("a hash with nothing opened says nothing about it", () => {
    expect(parseFlowHash("#table=main%2FOrder")).not.toHaveProperty("open");
  });

  test("the default state is an empty hash", () => {
    expect(flowHash({ showAll: false })).toBe("");
    expect(parseFlowHash("")).toEqual({ showAll: false });
  });
});

describe("a page showing both Architecture and Data flow", () => {
  test("an empty hash or #architecture shows Architecture, any other hash Data flow", () => {
    expect(screenOfHash("")).toBe("architecture");
    expect(screenOfHash(ARCHITECTURE_HASH)).toBe("architecture");
    expect(screenOfHash(DATA_FLOW_HASH)).toBe("dataFlow");
    expect(screenOfHash(flowHash({ table: "main/Order", showAll: false }))).toBe("dataFlow");
  });

  test("Data flow's default state keeps a hash that shows Data flow", () => {
    expect(inPageFlowHash({ showAll: false })).toBe(DATA_FLOW_HASH);
    expect(parseFlowHash(DATA_FLOW_HASH)).toEqual({ showAll: false });
    expect(inPageFlowHash({ table: "main/Order", showAll: false })).toBe("#table=main%2FOrder");
  });
});

const job = (name: string, workflow: string): GraphNode => ({
  id: `workflowJob:${name}`,
  kind: "workflowJob",
  name,
  parent: `workflow:${workflow}`,
});

const starts = (from: string, to: string): GraphEdge => ({
  from: `workflowJob:${from}`,
  to: `workflowJob:${to}`,
  relation: "start",
  origin: "code",
});

describe("mainJobOf", () => {
  const mainOf = (nodes: GraphNode[], edges: GraphEdge[] = []) => {
    const g = indexGraph(fixtureGraph({ nodes, edges }));
    return nodes
      .filter((node) => node.kind === "workflow")
      .map((workflow) => mainJobOf(g, workflow)?.name);
  };

  test("is the job the config names, even when the jobs start each other", () => {
    const workflow: GraphNode = {
      id: "workflow:loop",
      kind: "workflow",
      name: "loop",
      attrs: { mainJob: "workflowJob:z-main" },
    };
    const nodes = [workflow, job("z-main", "loop"), job("b-retry", "loop")];
    expect(mainOf(nodes, [starts("z-main", "b-retry"), starts("b-retry", "z-main")])).toEqual([
      "z-main",
    ]);
  });

  test("is shared by every workflow that names it", () => {
    const workflows = ["first", "second"].map((name): GraphNode => ({
      id: `workflow:${name}`,
      kind: "workflow",
      name,
      attrs: { mainJob: "workflowJob:shared" },
    }));
    expect(mainOf([...workflows, job("shared", "first")])).toEqual(["shared", "shared"]);
  });

  test("is the job no other job starts, when the config names none", () => {
    const nodes: GraphNode[] = [
      { id: "workflow:fulfil", kind: "workflow", name: "fulfil" },
      job("a-child", "fulfil"),
      job("z-main", "fulfil"),
    ];
    expect(mainOf(nodes, [starts("z-main", "a-child")])).toEqual(["z-main"]);
  });
});

describe("buildFunctionsView", () => {
  test("says a function that runs no code runs none, not that it uses no table", () => {
    const hook: GraphNode = {
      id: "executor:sync",
      kind: "executor",
      name: "sync",
      attrs: { operation: "graphql", runsCode: false },
    };
    const view = buildFunctionsView(fixtureGraph({ nodes: [hook] }), state({ fn: hook.id }));
    const row = view.groups.flatMap((group) => group.rows).find((r) => r.key === hook.id);
    expect(row?.summary).toBe("Runs no code");
  });

  test("lists resolvers by namespace, then executors, each with what it does", () => {
    const view = buildFunctionsView(fixtureGraph(), { byFunction: true, showAll: false });
    expect(
      view.groups.map((group) => [group.title, group.rows.map((row) => [row.name, row.summary])]),
    ).toEqual([
      [
        "Resolvers · orders",
        [
          ["createOrder", "1 write · 2 reads"],
          ["getCustomer", "1 read"],
          ["listOrders", "1 read"],
        ],
      ],
      ["Executors", [["order-audit", "1 write"]]],
    ]);
    expect(view.selected?.name).toBe("createOrder");
  });

  test("heads the selected function with what kind of thing it is", () => {
    const view = buildFunctionsView(fixtureGraph(), {
      byFunction: true,
      fn: "executor:order-audit",
      showAll: false,
    });
    expect(view.selected?.label).toBe("Executor · function");
  });

  test("narrows the list to the overview card it was opened from", () => {
    const view = buildFunctionsView(fixtureGraph(), {
      byFunction: true,
      scope: EXECUTORS_CARD,
      showAll: false,
    });
    expect(view.groups.map((group) => group.title)).toEqual(["Executors"]);
    expect(view.scope).toEqual({ key: EXECUTORS_CARD, label: "Executors" });
  });

  test("keeps the function in the URL hash", () => {
    const hash = flowHash({ byFunction: true, fn: "executor:order-audit", showAll: false });
    expect(parseFlowHash(hash)).toEqual({
      byFunction: true,
      fn: "executor:order-audit",
      showAll: false,
    });
  });
});

describe("navigatedSince", () => {
  const row = "fn:resolver:orders/createOrder";
  const scope = "resolverNamespace:orders";

  test.each([
    ["back from the other list", undefined, { row }, true],
    ["to another row", { row: "fn:executor:order-audit" }, { row }, true],
    ["into a card's list", { row }, { row, scope }, true],
    ["from one card's list to another's", { row, scope: EXECUTORS_CARD }, { row, scope }, true],
    ["nowhere in a card's list", { row, scope }, { row, scope }, false],
    ["from a card's list to every row", { row, scope }, { row }, false],
  ])("%s", (_, last, now, expected) => {
    expect(navigatedSince(last, now)).toBe(expected);
  });
});
