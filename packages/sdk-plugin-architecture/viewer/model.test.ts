import { describe, expect, test } from "vitest";
import {
  selectedIdOf,
  buildView,
  familyOf,
  type CardKind,
  type CardView,
  type EdgeView,
  type Family,
  type RowView,
  type View,
  type ViewState,
} from "./model";
import { fixtureGraph } from "./model.fixture";
import type { AppGraph, GraphEdge, GraphNode } from "@tailor-platform/sdk/cli";

function state(patch: Partial<ViewState> = {}): ViewState {
  return { expanded: new Set(), hiddenFamilies: new Set<Family>(), query: "", ...patch };
}

function byText(a: unknown, b: unknown): number {
  const [x, y] = [JSON.stringify(a), JSON.stringify(b)];
  return x < y ? -1 : x > y ? 1 : 0;
}

function card(view: View, id: string): CardView {
  const found = view.columns
    .flatMap((column) => column.cards)
    .find((candidate) => candidate.id === id);
  if (!found) throw new Error(`card ${id} not found`);
  return found;
}

function row(view: View, cardId: string, rowId: string): RowView {
  const found = card(view, cardId).rows.find((candidate) => candidate.id === rowId);
  if (!found) throw new Error(`row ${rowId} not found in ${cardId}`);
  return found;
}

function section(view: View, prefix: string) {
  return view.panel.sections.find((candidate) => candidate.title === prefix);
}

describe("familyOf", () => {
  test("maps every relation to its family", () => {
    expect(familyOf("expose")).toBe("wiring");
    expect(familyOf("auth")).toBe("wiring");
    expect(familyOf("idProvider")).toBe("wiring");
    expect(familyOf("userProfile")).toBe("wiring");
    expect(familyOf("origin")).toBe("wiring");
    expect(familyOf("trigger")).toBe("trigger");
    expect(familyOf("invoke")).toBe("trigger");
    expect(familyOf("start")).toBe("trigger");
    expect(familyOf("read")).toBe("data");
    expect(familyOf("write")).toBe("data");
    expect(familyOf("readSecret")).toBe("data");
  });
});

describe("buildView", () => {
  test("no selection: four columns, resolvers collapsed, one bundled data edge", () => {
    const view = buildView(fixtureGraph(), state());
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
      ["resolverNamespace:orders", "executor:order-audit"],
      ["tailordb:main", "secretVault:payments"],
    ]);
    const resolvers = card(view, "resolverNamespace:orders");
    expect(resolvers.rows).toEqual([]);
    expect(resolvers.more).toEqual({ hidden: 3, expanded: false });
    expect(resolvers.fact).toBe("3 resolvers · 2 queries, 1 mutation");
    expect(card(view, "tailordb:main").fact).toBe("3 tables");
    expect(card(view, "executor:order-audit").fact).toBe("On Order created");
    expect(card(view, "secretVault:payments").fact).toBe("1 secret read");
    expect(card(view, "auth:main-auth").fact).toBe("1 client · 1 machine user");
    const bundled = view.edges.filter(
      (edge) => edge.from === "resolverNamespace:orders" && edge.to === "tailordb:main",
    );
    expect(bundled).toEqual([
      {
        from: "resolverNamespace:orders",
        to: "tailordb:main",
        style: "dashed",
        active: false,
        dimmed: false,
      },
    ]);
    expect(view.panel.crumb).toBe("Overview");
    expect(view.results).toEqual([]);
  });

  test("type rows summarize readers and writers", () => {
    const view = buildView(fixtureGraph(), state());
    expect(row(view, "tailordb:main", "tailordbType:main/Order").summary).toBe("R 2 · W 1");
    expect(row(view, "tailordb:main", "tailordbType:main/Customer").summary).toBe("R 2 · W 0");
    expect(row(view, "tailordb:main", "tailordbType:main/AuditLog").summary).toBe("R 0 · W 1");
  });

  test("selecting a type lists only related resolvers, marks them, and draws one edge per row", () => {
    const view = buildView(fixtureGraph(), state({ selected: "tailordbType:main/Order" }));
    const resolvers = card(view, "resolverNamespace:orders");
    expect(resolvers.rows.map((r) => [r.id, r.mark])).toEqual([
      ["resolver:orders/createOrder", "RW"],
      ["resolver:orders/listOrders", "R"],
    ]);
    expect(resolvers.more).toEqual({ hidden: 1, expanded: false });
    expect(resolvers.dimmed).toBe(false);
    const toOrder = view.edges.filter(
      (edge) =>
        edge.to === "tailordb:main" && edge.toRow === "tailordbType:main/Order" && edge.active,
    );
    expect(
      toOrder
        .map((edge: EdgeView) => [edge.from, edge.fromRow ?? null, edge.style])
        .toSorted(byText),
    ).toEqual([
      ["executor:order-audit", null, "solid"],
      ["resolverNamespace:orders", "resolver:orders/createOrder", "dashed"],
      ["resolverNamespace:orders", "resolver:orders/listOrders", "dashed"],
    ]);
    expect(row(view, "tailordb:main", "tailordbType:main/Order").selected).toBe(true);
    expect(row(view, "tailordb:main", "tailordbType:main/Customer").dimmed).toBe(true);
    expect(card(view, "secretVault:payments").dimmed).toBe(true);
    expect(card(view, "executor:order-audit").dimmed).toBe(false);
    const inactive = view.edges.filter((edge) => !edge.active);
    expect(inactive.length).toBeGreaterThan(0);
    expect(inactive.every((edge) => edge.dimmed)).toBe(true);
  });

  test("selecting a function marks the types it touches and dims the others", () => {
    const view = buildView(fixtureGraph(), state({ selected: "resolver:orders/createOrder" }));
    const resolvers = card(view, "resolverNamespace:orders");
    expect(resolvers.rows.map((r) => [r.id, r.selected])).toEqual([
      ["resolver:orders/createOrder", true],
    ]);
    const types = card(view, "tailordb:main").rows;
    expect(types.map((r) => [r.id, r.mark, r.dimmed])).toEqual([
      ["tailordbType:main/AuditLog", undefined, true],
      ["tailordbType:main/Customer", "R", false],
      ["tailordbType:main/Order", "RW", false],
    ]);
    expect(row(view, "auth:main-auth", "machineUser:main-auth/admin").dimmed).toBe(false);
    expect(row(view, "auth:main-auth", "oauth2Client:main-auth/web").dimmed).toBe(true);
    expect(card(view, "executor:order-audit").dimmed).toBe(true);
    expect(view.panel).toMatchObject({
      crumb: "Resolver › orders",
      kind: "resolver",
      title: "createOrder",
      path: "resolvers/create-order.ts",
      attributes: [
        ["Operation", "Mutation"],
        ["Runs as", "Machine user admin"],
      ],
    });
    expect(view.panel.sections.map((s) => [s.title, s.count])).toEqual([
      ["Writes", 1],
      ["Reads", 1],
      ["Secrets", 1],
    ]);
    expect(section(view, "Writes")?.items).toEqual([
      { id: "tailordbType:main/Order", label: "Order", note: "TailorDB › main", mark: "RW" },
    ]);
    expect(section(view, "Reads")?.items.map((item) => item.label)).toEqual(["Customer"]);
    expect(section(view, "Secrets")?.items).toEqual([
      { id: "secret:payments/api-key", label: "api-key", note: "Secret Vault › payments" },
    ]);
  });

  test("the Auth card's user profile row keeps its summary and gets no mark", () => {
    const view = buildView(fixtureGraph(), state({ selected: "resolver:orders/getCustomer" }));
    const profile = row(view, "auth:main-auth", "tailordbType:main/Customer");
    expect(profile.mark).toBeUndefined();
    expect(profile.summary).toBe("User profile");
    expect(row(view, "tailordb:main", "tailordbType:main/Customer").mark).toBe("R");
  });

  test("selecting a secret vault lists its readers", () => {
    const view = buildView(fixtureGraph(), state({ selected: "secretVault:payments" }));
    expect(card(view, "resolverNamespace:orders").rows.map((r) => [r.id, r.mark])).toEqual([
      ["resolver:orders/createOrder", undefined],
    ]);
    expect(card(view, "secretVault:payments").selected).toBe(true);
    expect(card(view, "tailordb:main").dimmed).toBe(true);
    expect(view.panel.crumb).toBe("Secret Vault");
    expect(view.panel.title).toBe("payments");
    expect(view.panel.sections).toEqual([
      {
        title: "Secrets read",
        count: 1,
        items: [{ id: "secret:payments/api-key", label: "api-key", note: "1 reader" }],
      },
      {
        title: "Read by",
        count: 1,
        items: [
          { id: "resolver:orders/createOrder", label: "createOrder", note: "Resolver › orders" },
        ],
      },
    ]);
    const readEdge = view.edges.find((edge) => edge.to === "secretVault:payments");
    expect(readEdge).toMatchObject({
      from: "resolverNamespace:orders",
      fromRow: "resolver:orders/createOrder",
      toRow: "secret:payments/api-key",
      active: true,
    });
  });

  test("hidden families remove their edges and update counts", () => {
    const all = buildView(fixtureGraph(), state());
    expect(all.families).toEqual([
      { id: "wiring", label: "Wiring", count: 5, hidden: false },
      { id: "trigger", label: "Triggers", count: 1, hidden: false },
      { id: "data", label: "Data access", count: 3, hidden: false },
    ]);
    expect(all.edges).toHaveLength(9);

    const withoutData = buildView(fixtureGraph(), state({ hiddenFamilies: new Set(["data"]) }));
    expect(withoutData.families.find((family) => family.id === "data")).toEqual({
      id: "data",
      label: "Data access",
      count: 3,
      hidden: true,
    });
    expect(withoutData.edges).toHaveLength(6);
    expect(withoutData.edges.some((edge) => edge.to === "secretVault:payments")).toBe(false);
    expect(
      withoutData.edges.some(
        (edge) => edge.from === "resolverNamespace:orders" && edge.to === "tailordb:main",
      ),
    ).toBe(false);

    const selected = buildView(
      fixtureGraph(),
      state({ selected: "tailordbType:main/Order", hiddenFamilies: new Set(["data"]) }),
    );
    expect(selected.families.find((family) => family.id === "data")?.count).toBe(6);
    expect(
      selected.edges.some((edge) => edge.toRow === "tailordbType:main/Order" && edge.fromRow),
    ).toBe(false);
  });

  test("search returns at most 8 matches, case-insensitively", () => {
    const lines: GraphNode[] = Array.from({ length: 10 }, (_, index) => ({
      id: `tailordbType:main/OrderLine${index}`,
      kind: "tailordbType",
      name: `OrderLine${index}`,
      parent: "tailordb:main",
    }));
    const view = buildView(fixtureGraph({ nodes: lines }), state({ query: "oRdEr" }));
    expect(view.results).toHaveLength(8);
    expect(view.results.every((result) => result.label.toLowerCase().includes("order"))).toBe(true);

    const small = buildView(fixtureGraph(), state({ query: "ORDER" }));
    expect(small.results.map((result) => [result.label, result.kind]).toSorted(byText)).toEqual([
      ["Order", "tailordbType"],
      ["createOrder", "resolver"],
      ["listOrders", "resolver"],
      ["order-audit", "executor"],
      ["orders", "resolverNamespace"],
    ]);
    expect(buildView(fixtureGraph(), state({ query: "admin" })).results).toEqual([]);
    expect(buildView(fixtureGraph(), state({ query: "  " })).results).toEqual([]);
  });

  test("panel for a type: Written by, then Read by (readers that do not write), with counts", () => {
    const view = buildView(
      fixtureGraph(),
      state({ selected: "tailordbType:main/Order", erdHref: "/tailordb-erd" }),
    );
    expect(view.panel).toEqual({
      crumb: "TailorDB › main",
      kind: "tailordbType",
      title: "Order",
      attributes: [["Direct GraphQL access", "On"]],
      sections: [
        {
          title: "Written by",
          count: 1,
          items: [
            {
              id: "resolver:orders/createOrder",
              label: "createOrder",
              note: "Resolver › orders",
              mark: "RW",
            },
          ],
        },
        {
          title: "Read by",
          count: 1,
          items: [
            {
              id: "resolver:orders/listOrders",
              label: "listOrders",
              note: "Resolver › orders",
              mark: "R",
            },
          ],
        },
        {
          title: "Triggers",
          count: 1,
          items: [{ id: "executor:order-audit", label: "order-audit", note: "On Order created" }],
        },
      ],
      notices: [],
      links: [{ label: "Open in ERD", href: "/tailordb-erd" }],
    });
    const customer = buildView(fixtureGraph(), state({ selected: "tailordbType:main/Customer" }));
    expect(section(customer, "Used as")?.items).toEqual([
      { id: "auth:main-auth", label: "main-auth", note: "User profile" },
    ]);
  });

  test("panel for a type has no ERD link when the host provides none", () => {
    const view = buildView(fixtureGraph(), state({ selected: "tailordbType:main/Order" }));
    expect(view.panel.links).toEqual([]);
  });

  test("panel keeps an empty primary section as 'None found.' and drops empty secondary ones", () => {
    const type = buildView(fixtureGraph(), state({ selected: "tailordbType:main/AuditLog" }));
    expect(type.panel.sections).toEqual([
      {
        title: "Written by",
        count: 1,
        items: [{ id: "executor:order-audit", label: "order-audit", note: "Executor", mark: "W" }],
      },
      { title: "Read by", count: 0, items: [], empty: "None found." },
    ]);
    const fn = buildView(fixtureGraph(), state({ selected: "resolver:orders/getCustomer" }));
    expect(fn.panel.sections).toEqual([
      { title: "Writes", count: 0, items: [], empty: "None found." },
      {
        title: "Reads",
        count: 1,
        items: [
          {
            id: "tailordbType:main/Customer",
            label: "Customer",
            note: "TailorDB › main",
            mark: "R",
          },
        ],
      },
    ]);
    const vault = buildView(fixtureGraph(), state({ selected: "machineUser:main-auth/admin" }));
    expect(vault.panel.sections).toEqual([
      {
        title: "Used by",
        count: 1,
        items: [{ id: "resolver:orders/createOrder", label: "createOrder", note: "Runs as" }],
      },
      { title: "Uses", count: 0, items: [], empty: "None found." },
    ]);
  });

  test("unresolved references flag the function row and its card, and appear as a warning", () => {
    const graph = fixtureGraph({
      nodes: [
        {
          id: "resolver:orders/listOrders",
          kind: "resolver",
          name: "listOrders",
          parent: "resolverNamespace:orders",
          attrs: { operation: "query" },
          source: { file: "resolvers/list-orders.ts", line: 3 },
          unresolved: [{ file: "resolvers/list-orders.ts", line: 12 }, { file: "lib/db.ts" }],
        },
      ],
    });
    const overview = buildView(graph, state());
    expect(card(overview, "resolverNamespace:orders").flagged).toBe(true);
    expect(card(overview, "executor:order-audit").flagged).toBe(false);
    expect(overview.panel.notices[0]).toMatchObject({
      tone: "warn",
      title: "1 function has references that could not be resolved",
    });

    const selected = buildView(graph, state({ selected: "resolver:orders/listOrders" }));
    expect(row(selected, "resolverNamespace:orders", "resolver:orders/listOrders").flagged).toBe(
      true,
    );
    expect(selected.panel.path).toBe("resolvers/list-orders.ts:3");
    expect(selected.panel.notices).toEqual([
      {
        tone: "warn",
        title: "2 references could not be resolved",
        body: "resolvers/list-orders.ts:12, lib/db.ts",
      },
    ]);
    const clean = buildView(fixtureGraph(), state({ selected: "resolver:orders/listOrders" }));
    expect(clean.panel.notices).toEqual([]);
    expect(row(clean, "resolverNamespace:orders", "resolver:orders/listOrders").flagged).toBe(
      false,
    );
  });

  test("types and secrets say which functions have unresolved references", () => {
    const unresolved = [{ file: "lib/db.ts" }];
    const withUnresolved = (...ids: string[]) =>
      fixtureGraph({
        nodes: fixtureGraph()
          .nodes.filter((node) => ids.includes(node.id))
          .map((node) => ({ ...node, unresolved })),
      });
    const two = withUnresolved("resolver:orders/listOrders", "executor:order-audit");
    expect(buildView(two, state({ selected: "tailordbType:main/Customer" })).panel.notices).toEqual(
      [
        {
          tone: "info",
          title: "2 functions have references that could not be resolved",
          body: "They may also read or write this type: listOrders, order-audit",
        },
      ],
    );

    const one = withUnresolved("executor:order-audit");
    expect(buildView(one, state({ selected: "secretVault:payments" })).panel.notices).toEqual([
      {
        tone: "info",
        title: "1 function has references that could not be resolved",
        body: "They may also read this secret vault: order-audit",
      },
    ]);
    expect(buildView(one, state({ selected: "secret:payments/api-key" })).panel.notices).toEqual([
      {
        tone: "info",
        title: "1 function has references that could not be resolved",
        body: "They may also read this secret: order-audit",
      },
    ]);

    for (const selected of [
      "tailordbType:main/Customer",
      "secretVault:payments",
      "secret:payments/api-key",
    ]) {
      expect(buildView(fixtureGraph(), state({ selected })).panel.notices).toEqual([]);
    }
  });

  test("an empty graph still yields four columns and an ok notice", () => {
    const graph: AppGraph = { version: 1, app: { name: "empty" }, nodes: [], edges: [] };
    const view = buildView(graph, state({ selected: "tailordbType:main/Order", query: "x" }));
    expect(view.columns).toEqual([
      { title: "Entry & API", cards: [] },
      { title: "Auth", cards: [] },
      { title: "Logic", cards: [] },
      { title: "Data & secrets", cards: [] },
    ]);
    expect(view.edges).toEqual([]);
    expect(view.results).toEqual([]);
    expect(view.panel).toEqual({
      crumb: "Overview",
      title: "empty",
      attributes: [],
      sections: [],
      notices: [{ tone: "ok", title: "All table and secret references were resolved", body: "" }],
      links: [],
    });
  });

  test("a card with more than 20 rows is cut at 20 but keeps the selected row", () => {
    const types: GraphNode[] = Array.from({ length: 25 }, (_, index) => ({
      id: `tailordbType:main/T${String(index).padStart(2, "0")}`,
      kind: "tailordbType",
      name: `T${String(index).padStart(2, "0")}`,
      parent: "tailordb:main",
    }));
    const graph = fixtureGraph({ nodes: types });

    const overview = buildView(graph, state());
    expect(card(overview, "tailordb:main").rows).toHaveLength(20);
    expect(card(overview, "tailordb:main").more).toEqual({ hidden: 8, expanded: false });

    const selected = buildView(graph, state({ selected: "tailordbType:main/T24" }));
    const rows = card(selected, "tailordb:main").rows;
    expect(rows).toHaveLength(21);
    expect(rows.at(-1)).toMatchObject({ id: "tailordbType:main/T24", selected: true });
    expect(card(selected, "tailordb:main").more).toEqual({ hidden: 7, expanded: false });

    const expanded = buildView(graph, state({ expanded: new Set(["tailordb:main"]) }));
    expect(card(expanded, "tailordb:main").rows).toHaveLength(28);
    expect(card(expanded, "tailordb:main").more).toEqual({ hidden: 0, expanded: true });
  });

  test("jobs without a workflow are grouped into one extra card after the workflows", () => {
    const extra: GraphNode[] = [
      { id: "workflow:fulfil", kind: "workflow", name: "fulfil" },
      { id: "workflowJob:pack", kind: "workflowJob", name: "pack", parent: "workflow:fulfil" },
      { id: "workflowJob:cleanup", kind: "workflowJob", name: "cleanup" },
    ];
    const links: GraphEdge[] = [
      {
        from: "resolver:orders/createOrder",
        to: "workflow:fulfil",
        relation: "start",
        origin: "code",
      },
    ];
    const view = buildView(fixtureGraph({ nodes: extra, edges: links }), state());
    const logic = view.columns[2]?.cards ?? [];
    expect(
      logic.map((c): [string, CardKind, string, string?] => [c.id, c.kind, c.title, c.fact]),
    ).toEqual([
      [
        "resolverNamespace:orders",
        "resolverNamespace",
        "orders",
        "3 resolvers · 2 queries, 1 mutation",
      ],
      ["executor:order-audit", "executor", "order-audit", "On Order created"],
      ["workflow:fulfil", "workflow", "fulfil", "1 job"],
      ["workflowJobs:unassigned", "workflow", "Other jobs", "1 job"],
    ]);
    const job = buildView(
      fixtureGraph({ nodes: extra }),
      state({ selected: "workflowJob:cleanup" }),
    );
    expect(job.panel.crumb).toBe("Workflow job");
    expect(
      buildView(fixtureGraph(), state({ selected: "workflowJobs:unassigned" })).panel.crumb,
    ).toBe("Overview");
  });

  test("an undeclared secret is flagged and named in its vault's panel", () => {
    const graph = fixtureGraph({
      nodes: [
        {
          id: "secret:payments/legacy-key",
          kind: "secret",
          name: "legacy-key",
          parent: "secretVault:payments",
          attrs: { declared: false },
        },
      ],
    });
    const view = buildView(graph, state({ selected: "secret:payments/legacy-key" }));
    expect(row(view, "secretVault:payments", "secret:payments/legacy-key")).toMatchObject({
      flagged: true,
      selected: true,
      summary: "0 readers",
    });
    expect(view.panel.crumb).toBe("Secret Vault › payments");
    expect(view.panel.title).toBe("legacy-key");
    expect(card(view, "resolverNamespace:orders").rows.map((r) => r.id)).toEqual([
      "resolver:orders/createOrder",
    ]);
    const vault = buildView(graph, state({ selected: "secretVault:payments" }));
    expect(vault.panel.notices).toEqual([
      { tone: "warn", title: "Not defined in config", body: "legacy-key" },
    ]);
  });

  describe("services defined outside this project", () => {
    const expose = (to: string): GraphEdge => ({
      from: "application:shop",
      to,
      relation: "expose",
      origin: "config",
    });
    const externals: GraphNode[] = [
      { id: "resolverNamespace:shared", kind: "resolverNamespace", name: "shared" },
      { id: "auth:corp-auth", kind: "auth", name: "corp-auth" },
      { id: "idp:corp-idp", kind: "idp", name: "corp-idp" },
      { id: "tailordb:shared-db", kind: "tailordb", name: "shared-db" },
    ].map((node) => ({ ...node, attrs: { external: true } }) as GraphNode);
    const graph = fixtureGraph({
      nodes: externals,
      edges: externals.map((node) => expose(node.id)),
    });

    test("an external card shows the fact external and is not flagged", () => {
      const view = buildView(graph, state());
      for (const { id } of externals) {
        expect(card(view, id)).toMatchObject({ fact: "external", flagged: false });
      }
      expect(view.panel.notices.filter((notice) => notice.tone !== "info")).toEqual([
        { tone: "ok", title: "All table and secret references were resolved", body: "" },
      ]);
    });

    test.each(externals.map((node) => [node.id]))(
      "the panel of %s says it is defined outside this project",
      (id) => {
        const { panel } = buildView(graph, state({ selected: id }));
        expect(panel.sections).toEqual([
          {
            title: "Used by",
            count: 1,
            items: [{ id: "application:shop", label: "shop", note: "Exposes" }],
          },
          { title: "Uses", count: 0, items: [], empty: "None found." },
        ]);
        expect(panel.notices).toEqual([
          {
            tone: "info",
            title: "Defined outside this project",
            body: "Its contents are not analyzed.",
          },
        ]);
      },
    );
  });

  describe("functions that were not analyzed", () => {
    const notAnalyzed: GraphNode[] = [
      { id: "workflow:fulfil", kind: "workflow", name: "fulfil" },
      {
        id: "workflowJob:pack",
        kind: "workflowJob",
        name: "pack",
        parent: "workflow:fulfil",
        attrs: { analyzed: false },
      },
      {
        id: "workflowJob:cleanup",
        kind: "workflowJob",
        name: "cleanup",
        attrs: { analyzed: false },
      },
      {
        id: "resolver:orders/getCustomer",
        kind: "resolver",
        name: "getCustomer",
        parent: "resolverNamespace:orders",
        attrs: { operation: "query", analyzed: false },
      },
    ];
    const graph = fixtureGraph({ nodes: notAnalyzed });
    const titles = (view: View) => view.panel.sections.map((s) => s.title);

    test("flag their rows and cards", () => {
      const view = buildView(graph, state());
      expect(row(view, "workflow:fulfil", "workflowJob:pack").flagged).toBe(true);
      expect(card(view, "workflow:fulfil").flagged).toBe(true);
      expect(row(view, "workflowJobs:unassigned", "workflowJob:cleanup").flagged).toBe(true);
      expect(card(view, "workflowJobs:unassigned").flagged).toBe(true);
      expect(
        card(
          buildView(graph, state({ expanded: new Set(["resolverNamespace:orders"]) })),
          "resolverNamespace:orders",
        ).flagged,
      ).toBe(true);
    });

    test("their panel says so instead of listing no dependencies", () => {
      const job = buildView(graph, state({ selected: "workflowJob:cleanup" }));
      expect(job.panel.notices).toEqual([
        {
          tone: "warn",
          title: "Not analyzed",
          body: "No workflow reaches this job, so it is not bundled and its code was not analyzed.",
        },
      ]);
      expect(titles(job)).toEqual([]);

      const resolver = buildView(graph, state({ selected: "resolver:orders/getCustomer" }));
      expect(resolver.panel.notices).toEqual([
        {
          tone: "warn",
          title: "Not analyzed",
          body: "This function was not bundled, so its code was not analyzed.",
        },
      ]);
      expect(titles(resolver)).toEqual([]);
      expect(resolver.panel.attributes).toEqual([["Operation", "Query"]]);
    });

    test("the overview warns and names them", () => {
      expect(buildView(graph, state()).panel.notices).toEqual([
        {
          tone: "warn",
          title: "3 functions were not analyzed",
          body: "No workflow reaches these jobs, so they are not bundled: cleanup, pack\nThis function was not bundled: getCustomer",
        },
        {
          tone: "info",
          title: "main allows direct GraphQL access",
          body: "Clients can run create, update, delete, read on its tables without going through a function. That access is not shown here.",
        },
      ]);
      const one = fixtureGraph({ nodes: [notAnalyzed[2]!] });
      expect(buildView(one, state()).panel.notices[0]).toEqual({
        tone: "warn",
        title: "1 function was not analyzed",
        body: "No workflow reaches this job, so it is not bundled: cleanup",
      });
      const resolver = fixtureGraph({ nodes: [notAnalyzed[3]!] });
      expect(buildView(resolver, state()).panel.notices[0]).toEqual({
        tone: "warn",
        title: "1 function was not analyzed",
        body: "This function was not bundled: getCustomer",
      });
    });

    test("types, vaults and secrets say they may also use them", () => {
      const withUnresolved = fixtureGraph({
        nodes: [
          ...notAnalyzed,
          {
            ...fixtureGraph().nodes.find((n) => n.id === "executor:order-audit")!,
            unresolved: [{ file: "lib/db.ts" }],
          },
        ],
      });
      expect(
        buildView(withUnresolved, state({ selected: "tailordbType:main/Customer" })).panel.notices,
      ).toEqual([
        {
          tone: "info",
          title: "1 function has references that could not be resolved",
          body: "They may also read or write this type: order-audit",
        },
        {
          tone: "info",
          title: "3 functions were not analyzed",
          body: "They may also read or write this type: cleanup, getCustomer, pack",
        },
      ]);
      expect(buildView(graph, state({ selected: "secretVault:payments" })).panel.notices).toEqual([
        {
          tone: "info",
          title: "3 functions were not analyzed",
          body: "They may also read this secret vault: cleanup, getCustomer, pack",
        },
      ]);
      expect(
        buildView(graph, state({ selected: "secret:payments/api-key" })).panel.notices,
      ).toEqual([
        {
          tone: "info",
          title: "3 functions were not analyzed",
          body: "They may also read this secret: cleanup, getCustomer, pack",
        },
      ]);
    });
  });

  test("an executor that runs no code lists no code dependencies and is not flagged", () => {
    const executor = (name: string, operation: string, runsCode = false): GraphNode => ({
      id: `executor:${name}`,
      kind: "executor",
      name,
      attrs: { trigger: "schedule", operation, runsCode },
    });
    const graph = fixtureGraph({
      nodes: [
        executor("script", "script", true),
        executor("sync", "graphql"),
        executor("notify", "webhook"),
        executor("kickoff", "workflow"),
        { id: "workflow:fulfil", kind: "workflow", name: "fulfil" },
      ],
      edges: [
        { from: "executor:kickoff", to: "workflow:fulfil", relation: "invoke", origin: "config" },
      ],
    });
    const overview = buildView(graph, state());
    for (const id of ["executor:sync", "executor:notify", "executor:kickoff"]) {
      expect(card(overview, id).flagged).toBe(false);
    }
    expect(overview.panel.notices[0]?.tone).toBe("ok");

    const sync = buildView(graph, state({ selected: "executor:sync" }));
    expect(sync.panel.sections).toEqual([]);
    expect(sync.panel.notices).toEqual([
      {
        tone: "info",
        title: "Runs a GraphQL operation",
        body: "Data it reads or writes through GraphQL is not shown.",
      },
    ]);
    const notify = buildView(graph, state({ selected: "executor:notify" }));
    expect(notify.panel.sections).toEqual([]);
    expect(notify.panel.notices).toEqual([]);
    const script = buildView(graph, state({ selected: "executor:script" }));
    expect(script.panel.sections.map((s) => s.title)).toContain("Reads");
    const kickoff = buildView(graph, state({ selected: "executor:kickoff" }));
    expect(kickoff.panel.sections.map((s) => [s.title, s.items.map((i) => i.label)])).toEqual([
      ["Starts", ["fulfil"]],
    ]);
  });

  test("a stale selection behaves as no selection", () => {
    const view = buildView(fixtureGraph(), state({ selected: "resolver:orders/removed" }));
    expect(view.panel.crumb).toBe("Overview");
    expect(view.edges.every((edge) => !edge.dimmed && !edge.active)).toBe(true);
  });
});

describe("edges between the same endpoints", () => {
  test("a config edge and a code edge of different families are drawn as separate edges", () => {
    const graph = fixtureGraph({
      edges: [
        {
          from: "executor:order-audit",
          to: "tailordbType:main/Order",
          relation: "read",
          origin: "code",
        },
      ],
    });
    const view = buildView(graph, state({ selected: "tailordbType:main/Order" }));
    const fromExecutor = view.edges.filter(
      (edge) => edge.from === "executor:order-audit" && edge.toRow === "tailordbType:main/Order",
    );
    expect(fromExecutor.map((edge) => edge.style).toSorted()).toEqual(["dashed", "solid"]);
  });
});

describe("search results", () => {
  test("carry the parent so same-named resources in different namespaces can be told apart", () => {
    const graph = fixtureGraph({
      nodes: [
        { id: "resolverNamespace:billing", kind: "resolverNamespace", name: "billing" },
        {
          id: "resolver:billing/createOrder",
          kind: "resolver",
          name: "createOrder",
          parent: "resolverNamespace:billing",
        },
      ],
    });
    const results = buildView(graph, state({ query: "createOrder" })).results;
    expect(results.map((result) => [result.id, result.crumb]).toSorted(byText)).toEqual([
      ["resolver:billing/createOrder", "Resolver › billing"],
      ["resolver:orders/createOrder", "Resolver › orders"],
    ]);
  });
});

describe("direct GraphQL access", () => {
  function withAccess(namespace: string, types: Record<string, string>): AppGraph {
    const base = fixtureGraph();
    return fixtureGraph({
      nodes: [
        {
          ...base.nodes.find((n) => n.id === "tailordb:main")!,
          attrs: { gqlOperations: namespace },
        },
        ...Object.entries(types).map(([name, gqlOperations]) => ({
          ...base.nodes.find((n) => n.id === `tailordbType:main/${name}`)!,
          attrs: { gqlOperations },
        })),
      ],
    });
  }
  const infoTitles = (graph: AppGraph) =>
    buildView(graph, state())
      .panel.notices.filter((notice) => notice.tone === "info")
      .map((notice) => notice.title);

  test("the type panel shows the type's own access, not its namespace's", () => {
    const graph = withAccess("read", { Order: "read", Customer: "", AuditLog: "" });
    const attributesOf = (id: string) => buildView(graph, state({ selected: id })).panel.attributes;
    expect(attributesOf("tailordbType:main/Order")).toEqual([["Direct GraphQL access", "On"]]);
    expect(attributesOf("tailordbType:main/Customer")).toEqual([["Direct GraphQL access", "Off"]]);
  });

  test("the overview counts the accessible types when only some are", () => {
    const graph = withAccess("read", { Order: "read", Customer: "", AuditLog: "" });
    expect(infoTitles(graph)).toEqual(["main (1 of 3 tables) allows direct GraphQL access"]);
    expect(infoTitles(fixtureGraph())).toEqual(["main allows direct GraphQL access"]);
  });

  test("the overview notice names the operations clients can run", () => {
    const infoBodies = (graph: AppGraph) =>
      buildView(graph, state())
        .panel.notices.filter((notice) => notice.tone === "info")
        .map((notice) => notice.body);
    const readOnly = withAccess("read", { Order: "read", Customer: "read", AuditLog: "read" });
    expect(infoBodies(readOnly)).toEqual([
      "Clients can run read on its tables without going through a function. That access is not shown here.",
    ]);
    expect(infoBodies(fixtureGraph())).toEqual([
      "Clients can run create, update, delete, read on its tables without going through a function. That access is not shown here.",
    ]);
  });

  test("several namespaces with access share one notice", () => {
    const graph = fixtureGraph({
      nodes: [
        {
          id: "tailordb:analytics",
          kind: "tailordb",
          name: "analytics",
          attrs: { gqlOperations: "read" },
        },
        {
          id: "tailordbType:analytics/Event",
          kind: "tailordbType",
          name: "Event",
          parent: "tailordb:analytics",
          attrs: { gqlOperations: "read" },
        },
      ],
    });
    const info = buildView(graph, state()).panel.notices.filter((notice) => notice.tone === "info");
    expect(info).toEqual([
      {
        tone: "info",
        title: "analytics and main allow direct GraphQL access",
        body: "Clients can run create, update, delete, read on their tables without going through a function. That access is not shown here.",
      },
    ]);
  });

  test("the namespace panel states its access", () => {
    const attributesOf = (graph: AppGraph) =>
      buildView(graph, state({ selected: "tailordb:main" })).panel.attributes;
    expect(attributesOf(fixtureGraph())).toEqual([
      ["Summary", "3 tables"],
      ["Direct GraphQL access", "On"],
    ]);
    expect(attributesOf(withAccess("", { Order: "", Customer: "", AuditLog: "" }))).toEqual([
      ["Summary", "3 tables"],
      ["Direct GraphQL access", "Off"],
    ]);
  });

  test("no type accessible: no notice and no access fact", () => {
    const graph = withAccess("", { Order: "", Customer: "", AuditLog: "" });
    expect(infoTitles(graph)).toEqual([]);
    expect(card(buildView(graph, state()), "tailordb:main").fact).toBe("3 tables");
  });
});

describe("selectedIdOf", () => {
  test("names a selected card, a selected row, or nothing", () => {
    const graph = fixtureGraph();
    expect(selectedIdOf(buildView(graph, state({ selected: "tailordb:main" })))).toBe(
      "tailordb:main",
    );
    expect(selectedIdOf(buildView(graph, state({ selected: "tailordbType:main/Order" })))).toBe(
      "tailordbType:main/Order",
    );
    expect(selectedIdOf(buildView(graph, state()))).toBeUndefined();
  });
});
