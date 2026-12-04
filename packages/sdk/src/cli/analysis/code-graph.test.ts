import { describe, expect, test } from "vitest";
import { mergeCodeGraph } from "./code-graph";
import type { GraphEdge, GraphNode } from "./graph";

function projectBundle(code: string, source = "/proj/resolvers/fn.ts"): string {
  const lines = code.split("\n").length;
  const map = {
    version: 3,
    sources: [source],
    names: [],
    mappings: ["AAAA", ...Array.from({ length: lines - 1 }, () => "AACA")].join(";"),
  };
  const encoded = Buffer.from(JSON.stringify(map)).toString("base64");
  return `${code}\n//# sourceMappingURL=data:application/json;base64,${encoded}`;
}

const resolver: GraphNode = { id: "resolver:api/fn", kind: "resolver", name: "fn" };
const typeNode = (namespace: string, name: string): GraphNode => ({
  id: `tailordbType:${namespace}/${name}`,
  kind: "tailordbType",
  name,
  parent: `tailordb:${namespace}`,
});
const tailordb = (namespace: string): GraphNode => ({
  id: `tailordb:${namespace}`,
  kind: "tailordb",
  name: namespace,
});

const merge = (nodes: GraphNode[], code: string, edges: GraphEdge[] = []) =>
  mergeCodeGraph(
    { name: "app" },
    { nodes, edges },
    [{ nodeId: resolver.id, code: projectBundle(code) }],
    "/proj",
  );

describe("mergeCodeGraph", () => {
  test("a type name present in two namespaces gets an edge to each", () => {
    const graph = merge(
      [
        resolver,
        tailordb("main"),
        tailordb("archive"),
        typeNode("main", "Order"),
        typeNode("archive", "Order"),
      ],
      `db.selectFrom("Order");`,
    );
    const reads = graph.edges.filter((e) => e.relation === "read");
    expect(reads.map((e) => e.to)).toEqual([
      "tailordbType:archive/Order",
      "tailordbType:main/Order",
    ]);
    expect(reads[0]).toEqual({
      from: "resolver:api/fn",
      to: "tailordbType:archive/Order",
      relation: "read",
      origin: "code",
      source: { file: "resolvers/fn.ts", line: 1 },
    });
  });

  test("references in a package outside the base directory keep a path relative to it", () => {
    const graph = mergeCodeGraph(
      { name: "app" },
      { nodes: [resolver, tailordb("main"), typeNode("main", "Order")], edges: [] },
      [
        {
          nodeId: resolver.id,
          code: projectBundle(`db.selectFrom("Order");`, "/shared-lib/queries.ts"),
        },
      ],
      "/proj",
    );
    expect(graph.edges.map((e) => e.source)).toEqual([
      { file: "../shared-lib/queries.ts", line: 1 },
    ]);
  });

  test("a table name that is not a type is dropped, not unresolved", () => {
    const graph = merge(
      [resolver, tailordb("main"), typeNode("main", "Order")],
      `db.selectFrom("recent");`,
    );
    expect(graph.edges).toEqual([]);
    expect(graph.nodes.find((n) => n.id === resolver.id)?.unresolved).toBeUndefined();
  });

  test("references the scanner cannot resolve are listed on the function", () => {
    const graph = merge([resolver], `db.selectFrom(name);\ndb.insertInto(other);`);
    expect(graph.nodes.find((n) => n.id === resolver.id)?.unresolved).toEqual([
      { file: "resolvers/fn.ts", line: 1 },
      { file: "resolvers/fn.ts", line: 2 },
    ]);
  });

  test("a secret the config does not declare gets an undeclared node", () => {
    const graph = merge([resolver], `globalThis.tailor.secretmanager.getSecret("vault", "token");`);
    expect(graph.nodes).toContainEqual({
      id: "secretVault:vault",
      kind: "secretVault",
      name: "vault",
      attrs: { declared: false },
    });
    expect(graph.nodes).toContainEqual({
      id: "secret:vault/token",
      kind: "secret",
      name: "token",
      parent: "secretVault:vault",
      attrs: { declared: false },
    });
    expect(graph.edges).toContainEqual(
      expect.objectContaining({
        from: resolver.id,
        to: "secret:vault/token",
        relation: "readSecret",
      }),
    );
  });

  test("code without a sourcemap contributes nothing", () => {
    const graph = mergeCodeGraph(
      { name: "app" },
      { nodes: [resolver, tailordb("main"), typeNode("main", "Order")], edges: [] },
      [{ nodeId: resolver.id, code: `db.selectFrom("Order");` }],
      "/proj",
    );
    expect(graph.edges).toEqual([]);
  });

  test("edges to nodes that do not exist are dropped", () => {
    const graph = merge([resolver], `globalThis.tailor.workflow.startWorkflow("missing", {});`, [
      { from: resolver.id, to: "workflow:gone", relation: "invoke", origin: "config" },
    ]);
    expect(graph.edges).toEqual([]);
  });

  test("jobs belong to the first workflow reaching them without passing through another main job", () => {
    const job = (name: string, parent?: string): GraphNode => ({
      id: `workflowJob:${name}`,
      kind: "workflowJob",
      name,
      ...(parent !== undefined && { parent }),
    });
    const start = (from: string, to: string): GraphEdge => ({
      from: `workflowJob:${from}`,
      to: `workflowJob:${to}`,
      relation: "start",
      origin: "code",
    });
    const graph = mergeCodeGraph(
      { name: "app" },
      {
        nodes: [
          { id: "workflow:b", kind: "workflow", name: "b" },
          { id: "workflow:a", kind: "workflow", name: "a" },
          job("main-b", "workflow:b"),
          job("main-a", "workflow:a"),
          job("shared"),
          job("deep"),
          job("only-b"),
          job("orphan"),
        ],
        edges: [
          start("main-b", "shared"),
          start("main-b", "only-b"),
          start("main-a", "shared"),
          start("shared", "deep"),
          start("deep", "main-b"),
        ],
      },
      [],
      "/proj",
    );
    const parentOf = (name: string) =>
      graph.nodes.find((n) => n.id === `workflowJob:${name}`)?.parent;
    expect(parentOf("shared")).toBe("workflow:a");
    expect(parentOf("deep")).toBe("workflow:a");
    expect(parentOf("only-b")).toBe("workflow:b");
    expect(parentOf("main-b")).toBe("workflow:b");
    expect(parentOf("orphan")).toBeUndefined();
  });

  test("functions expected to have code but without a bundle are marked not analyzed", () => {
    const executor = (name: string, operation: string, runsCode = false): GraphNode => ({
      id: `executor:${name}`,
      kind: "executor",
      name,
      attrs: { trigger: "schedule", operation, runsCode },
    });
    const graph = mergeCodeGraph(
      { name: "app" },
      {
        nodes: [
          resolver,
          { id: "resolver:api/other", kind: "resolver", name: "other" },
          { id: "workflowJob:orphan", kind: "workflowJob", name: "orphan" },
          { id: "authHook:main/beforeLogin", kind: "authHook", name: "beforeLogin" },
          executor("fn", "function", true),
          executor("job", "jobFunction", true),
          executor("script", "script", true),
          executor("gql", "graphql"),
          executor("hook", "webhook"),
          executor("flow", "workflow"),
          tailordb("main"),
        ],
        edges: [],
      },
      [{ nodeId: resolver.id, code: projectBundle(`db.selectFrom("Order");`) }],
      "/proj",
    );
    expect(graph.nodes.filter((n) => n.attrs?.analyzed === false).map((n) => n.id)).toEqual([
      "authHook:main/beforeLogin",
      "executor:fn",
      "executor:job",
      "executor:script",
      "resolver:api/other",
      "workflowJob:orphan",
    ]);
    expect(graph.nodes.find((n) => n.id === resolver.id)?.attrs).toBeUndefined();
    expect(graph.nodes.find((n) => n.id === "executor:gql")?.attrs).toEqual({
      trigger: "schedule",
      operation: "graphql",
      runsCode: false,
    });
  });
});
