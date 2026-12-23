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
  usageSummary,
  type FlowState,
} from "./flow-model";
import { EXECUTORS_CARD, WORKFLOWS_CARD } from "./graph";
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

  test("shows what writes and reads a table, and what runs when it changes, one step further", () => {
    const { selected } = buildFlowView(fixtureGraph(), state({ table: "main/Order" }));
    expect(selected?.uses).toEqual([
      {
        relation: "write",
        items: [
          {
            id: "resolver:orders/createOrder",
            kind: "resolver",
            name: "createOrder",
            label: "Resolver",
            source: "resolvers/create-order.ts",
            next: [],
          },
        ],
      },
      {
        relation: "read",
        items: [
          {
            id: "resolver:orders/createOrder",
            kind: "resolver",
            name: "createOrder",
            label: "Resolver",
            source: "resolvers/create-order.ts",
            next: [],
          },
        ],
      },
      {
        relation: "read",
        items: [
          {
            id: "resolver:orders/listOrders",
            kind: "resolver",
            name: "listOrders",
            label: "Resolver",
            source: "resolvers/list-orders.ts",
            next: [],
          },
        ],
      },
    ]);
    expect(selected?.effects).toEqual([
      {
        events: ["create"],
        item: {
          id: "executor:order-audit",
          kind: "executor",
          name: "order-audit",
          label: "Executor · function",
          source: "executors/order-audit.ts",
          next: [
            { verb: "writes", kind: "tailordbType", name: "AuditLog", table: "main/AuditLog" },
          ],
        },
      },
    ]);
  });

  test("the line an edge was found on wins over the function's file", () => {
    const graph = fixtureGraph({
      edges: [
        {
          from: "resolver:orders/getCustomer",
          to: "tailordbType:main/AuditLog",
          relation: "read",
          origin: "code",
          source: { file: "resolvers/audit.ts", line: 12 },
        },
      ],
    });
    const { selected } = buildFlowView(graph, state({ table: "main/AuditLog" }));
    expect(selected?.uses.find((use) => use.relation === "read")?.items[0]?.source).toBe(
      "resolvers/audit.ts:12",
    );
  });

  test("lists the auth service that uses a table as its user profile", () => {
    const { selected } = buildFlowView(fixtureGraph(), state({ table: "main/Customer" }));
    expect(selected?.uses.map((use) => use.relation)).toEqual(["read", "read", "userProfile"]);
    expect(selected?.uses.at(-1)?.items).toEqual([
      {
        id: "auth:main-auth",
        kind: "auth",
        name: "main-auth",
        label: "Auth",
        next: [],
      },
    ]);
  });

  test("puts functions that touch a table on one shared line together, counted once", () => {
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
    const view = buildFlowView(graph, state({ table: "main/AuditLog" }));
    const shared = view.selected?.uses.find((use) => use.items.length > 1);
    expect(shared?.source).toBe("modules/audit/register.ts:83");
    expect(shared?.items.map((item) => [item.name, item.source])).toEqual([
      ["getCustomer", "resolvers/get-customer.ts"],
      ["listOrders", "resolvers/list-orders.ts"],
    ]);
    expect(view.tables.find((row) => row.name === "AuditLog")?.writers).toBe(
      view.selected?.uses.filter((use) => use.relation === "write").length ?? 0,
    );
  });

  test("lists each executor once with its events, those without events last", () => {
    const executors: GraphNode[] = [
      {
        id: "executor:order-sync",
        kind: "executor",
        name: "order-sync",
        attrs: {
          trigger: "record",
          triggerDetail: "tailordb.type_record.updated,tailordb.type_record.deleted",
          operation: "workflow",
        },
      },
      {
        id: "executor:order-any",
        kind: "executor",
        name: "order-any",
        attrs: { trigger: "record" },
      },
      { id: "workflow:sync", kind: "workflow", name: "sync" },
    ];
    const edge = (from: string, to: string, relation: GraphEdge["relation"]): GraphEdge => ({
      from,
      to,
      relation,
      origin: "config",
    });
    const graph = fixtureGraph({
      nodes: executors,
      edges: [
        edge("executor:order-sync", "tailordbType:main/Order", "trigger"),
        edge("executor:order-sync", "workflow:sync", "invoke"),
        edge("executor:order-any", "tailordbType:main/Order", "trigger"),
      ],
    });
    const { selected } = buildFlowView(graph, state({ table: "main/Order" }));
    expect(selected?.effects.map((effect) => [effect.item.name, effect.events])).toEqual([
      ["order-audit", ["create"]],
      ["order-sync", ["update", "delete"]],
      ["order-any", []],
    ]);
    expect(selected?.effects[1]?.item.next).toEqual([
      { verb: "starts", kind: "workflow", name: "sync" },
    ]);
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

  test("names the writes GraphQL clients can make directly, from the table's own settings", () => {
    expect(
      buildFlowView(fixtureGraph(), state({ table: "main/Order" })).selected?.clientWrites,
    ).toEqual(["create", "update", "delete"]);
    const readOnly = fixtureGraph({
      nodes: [
        {
          id: "tailordbType:main/Order",
          kind: "tailordbType",
          name: "Order",
          parent: "tailordb:main",
          attrs: { gqlOperations: "read" },
        },
      ],
    });
    expect(
      buildFlowView(readOnly, state({ table: "main/Order" })).selected?.clientWrites,
    ).toBeUndefined();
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

  test("names only the executors whose events match a write GraphQL clients can make", () => {
    const createOnly = (triggerDetail: string) =>
      fixtureGraph({
        nodes: [
          {
            id: "tailordbType:main/Order",
            kind: "tailordbType",
            name: "Order",
            parent: "tailordb:main",
            attrs: { gqlOperations: "create,read" },
          },
          {
            id: "executor:order-audit",
            kind: "executor",
            name: "order-audit",
            attrs: { trigger: "record", triggerDetail, operation: "function" },
          },
        ],
      });
    const view = (detail: string) =>
      buildFlowView(createOnly(detail), state({ table: "main/Order" })).selected;
    expect(view("tailordb.type_record.created")?.clientEffects).toEqual(["order-audit"]);
    expect(view("tailordb.type_record.deleted")?.clientEffects).toBeUndefined();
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

describe("buildFunctionsView", () => {
  const workflowGraph = () =>
    fixtureGraph({
      nodes: [
        { id: "workflow:fulfil", kind: "workflow", name: "fulfil" },
        {
          id: "workflowJob:z-main",
          kind: "workflowJob",
          name: "z-main",
          parent: "workflow:fulfil",
        },
        {
          id: "workflowJob:a-child",
          kind: "workflowJob",
          name: "a-child",
          parent: "workflow:fulfil",
        },
        { id: "workflowJob:loose", kind: "workflowJob", name: "loose", attrs: { analyzed: false } },
        {
          id: "executor:kick",
          kind: "executor",
          name: "kick",
          attrs: { trigger: "workflow", triggerDetail: "workflow.workflow_execution.started" },
        },
        {
          id: "executor:job-watch",
          kind: "executor",
          name: "job-watch",
          attrs: {
            trigger: "workflow",
            triggerDetail: "workflow.workflow_execution.job_execution.failed",
          },
        },
      ],
      edges: [
        {
          from: "workflowJob:z-main",
          to: "workflowJob:a-child",
          relation: "start",
          origin: "code",
        },
        {
          from: "resolver:orders/createOrder",
          to: "workflow:fulfil",
          relation: "start",
          origin: "code",
        },
        {
          from: "resolver:orders/createOrder",
          to: "workflowJob:loose",
          relation: "start",
          origin: "code",
        },
        { from: "executor:kick", to: "workflow:fulfil", relation: "trigger", origin: "config" },
        {
          from: "executor:job-watch",
          to: "workflow:fulfil",
          relation: "trigger",
          origin: "config",
        },
      ],
    });

  test("a job two workflows share lists the job-event executors of both", () => {
    const graph = fixtureGraph({
      nodes: [
        ...["a", "b"].flatMap((w): GraphNode[] => [
          { id: `workflow:${w}`, kind: "workflow", name: w },
          {
            id: `workflowJob:${w}-main`,
            kind: "workflowJob",
            name: `${w}-main`,
            parent: `workflow:${w}`,
          },
          {
            id: `executor:${w}-watch`,
            kind: "executor",
            name: `${w}-watch`,
            attrs: {
              trigger: "workflow",
              triggerDetail: "workflow.workflow_execution.job_execution.failed",
            },
          },
        ]),
        { id: "workflowJob:shared", kind: "workflowJob", name: "shared", parent: "workflow:a" },
      ],
      edges: ["a", "b"].flatMap((w): GraphEdge[] => [
        {
          from: `workflowJob:${w}-main`,
          to: "workflowJob:shared",
          relation: "start",
          origin: "code",
        },
        {
          from: `executor:${w}-watch`,
          to: `workflow:${w}`,
          relation: "trigger",
          origin: "config",
        },
      ]),
    });
    const view = buildFunctionsView(graph, {
      byFunction: true,
      fn: "workflowJob:shared",
      showAll: false,
    });
    const after = view.selected?.sections.find((section) => section.title === "Runs after it");
    expect(after?.rows.map((row) => [row.name, row.note])).toEqual([
      ["a-watch", "on job failed of a"],
      ["b-watch", "on job failed of b"],
    ]);
  });

  test("a function that does not run code claims nothing it does not do", () => {
    const graph = fixtureGraph({
      nodes: [
        {
          id: "executor:sync",
          kind: "executor",
          name: "sync",
          attrs: { trigger: "record", operation: "graphql", runsCode: false },
        },
      ],
    });
    const view = buildFunctionsView(graph, {
      byFunction: true,
      fn: "executor:sync",
      showAll: false,
    });
    expect(view.selected?.missing).toEqual([]);
  });

  test("every workflow that starts at a shared main job opens it", () => {
    const graph = fixtureGraph({
      nodes: [
        {
          id: "workflow:first-workflow",
          kind: "workflow",
          name: "first-workflow",
          attrs: { mainJob: "workflowJob:shared-main" },
        },
        {
          id: "workflow:second-workflow",
          kind: "workflow",
          name: "second-workflow",
          attrs: { mainJob: "workflowJob:shared-main" },
        },
        {
          id: "workflowJob:shared-main",
          kind: "workflowJob",
          name: "shared-main",
          parent: "workflow:first-workflow",
        },
      ],
      edges: ["first-workflow", "second-workflow"].map((name) => ({
        from: "resolver:orders/createOrder",
        to: `workflow:${name}`,
        relation: "start" as const,
        origin: "code" as const,
      })),
    });
    const view = buildFunctionsView(graph, {
      byFunction: true,
      fn: "resolver:orders/createOrder",
      showAll: false,
    });
    const starts = view.selected?.sections.find((section) => section.title === "Starts");
    expect(
      starts?.rows.filter((row) => row.name.endsWith("-workflow")).map((row) => row.fn),
    ).toEqual(["workflowJob:shared-main", "workflowJob:shared-main"]);
    const second = starts?.rows.find((row) => row.name === "second-workflow");
    expect(second?.next?.map((step) => step.name)).toEqual(["shared-main"]);
    expect(second?.none).toBeUndefined();
  });

  test("a workflow opens at the job its config names, even when its jobs start each other", () => {
    const graph = fixtureGraph({
      nodes: [
        {
          id: "workflow:loop",
          kind: "workflow",
          name: "loop",
          attrs: { mainJob: "workflowJob:z-main" },
        },
        {
          id: "workflowJob:z-main",
          kind: "workflowJob",
          name: "z-main",
          parent: "workflow:loop",
        },
        {
          id: "workflowJob:b-retry",
          kind: "workflowJob",
          name: "b-retry",
          parent: "workflow:loop",
        },
        { id: "workflowJob:a-leaf", kind: "workflowJob", name: "a-leaf", parent: "workflow:loop" },
      ],
      edges: [
        {
          from: "workflowJob:z-main",
          to: "workflowJob:b-retry",
          relation: "start",
          origin: "code",
        },
        {
          from: "workflowJob:b-retry",
          to: "workflowJob:z-main",
          relation: "start",
          origin: "code",
        },
        { from: "workflowJob:z-main", to: "workflowJob:a-leaf", relation: "start", origin: "code" },
        {
          from: "resolver:orders/createOrder",
          to: "workflow:loop",
          relation: "start",
          origin: "code",
        },
      ],
    });
    const view = buildFunctionsView(graph, {
      byFunction: true,
      fn: "resolver:orders/createOrder",
      showAll: false,
    });
    const starts = view.selected?.sections.find((section) => section.title === "Starts");
    expect(starts?.rows.find((row) => row.name === "loop")?.fn).toBe("workflowJob:z-main");
  });

  test("a workflow opens at the job no other job starts", () => {
    const view = buildFunctionsView(workflowGraph(), {
      byFunction: true,
      fn: "resolver:orders/createOrder",
      showAll: false,
    });
    const starts = view.selected?.sections.find((section) => section.title === "Starts");
    expect(starts?.rows.find((row) => row.name === "fulfil")?.fn).toBe("workflowJob:z-main");
    expect(starts?.rows.find((row) => row.name === "loose")?.none).toBe("Not analyzed");
  });

  test("a workflow trigger names its events, and a job lists executors on job events", () => {
    const graph = workflowGraph();
    const kick = buildFunctionsView(graph, {
      byFunction: true,
      fn: "executor:kick",
      showAll: false,
    });
    expect(kick.selected?.sections[0]?.rows[0]).toMatchObject({
      name: "fulfil",
      note: "on started",
    });
    const job = buildFunctionsView(graph, {
      byFunction: true,
      fn: "workflowJob:a-child",
      showAll: false,
    });
    const after = job.selected?.sections.find((section) => section.title === "Runs after it");
    expect(after?.rows.map((row) => [row.name, row.note])).toEqual([
      ["job-watch", "on job failed of fulfil"],
    ]);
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

  test("shows what starts a function, what it reads and writes, and what runs next", () => {
    const view = buildFunctionsView(fixtureGraph(), {
      byFunction: true,
      fn: "resolver:orders/createOrder",
      showAll: false,
    });
    const sections = view.selected?.sections.map((section) => [
      section.title,
      section.rows.map((row) => [
        row.name,
        row.note,
        row.next.map((step) => `${step.verb} ${step.name}`),
        row.none,
      ]),
    ]);
    expect(sections).toEqual([
      ["Runs when", [["shop", "GraphQL mutation", [], undefined]]],
      [
        "Reads",
        [
          ["api-key", "secret", [], undefined],
          ["Customer", undefined, [], undefined],
          ["Order", undefined, [], undefined],
        ],
      ],
      ["Writes", [["Order", undefined, ["runs on create order-audit"], undefined]]],
    ]);
    expect(view.selected?.missing).toEqual(["starts nothing"]);
  });

  test("an executor runs on its table's events and its writes say when nothing follows", () => {
    const view = buildFunctionsView(fixtureGraph(), {
      byFunction: true,
      fn: "executor:order-audit",
      showAll: false,
    });
    expect(view.selected?.label).toBe("Executor · function");
    expect(
      view.selected?.sections.map((section) => [
        section.title,
        section.rows[0]?.name,
        section.rows[0]?.note ?? section.rows[0]?.none,
      ]),
    ).toEqual([
      ["Runs when", "Order", "on create"],
      ["Writes", "AuditLog", "No executor runs on AuditLog"],
    ]);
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
