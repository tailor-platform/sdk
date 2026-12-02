import { describe, expect, test } from "vitest";
import { finalizeGraph, nodeId, type GraphEdge, type GraphNode } from "./graph";

describe("nodeId", () => {
  test("joins kind and parts", () => {
    expect(nodeId("tailordbType", "main-db", "Order")).toBe("tailordbType:main-db/Order");
  });
});

describe("finalizeGraph", () => {
  const edge: GraphEdge = {
    from: "executor:a",
    to: "tailordbType:db/Order",
    relation: "write",
    origin: "code",
  };

  test("sorts and de-duplicates so output is deterministic", () => {
    const a: GraphNode = { id: "executor:b", kind: "executor", name: "b" };
    const b: GraphNode = { id: "executor:a", kind: "executor", name: "a" };
    const g = finalizeGraph({ name: "app" }, [a, b, b], [edge, { ...edge }]);
    expect(g.nodes.map((n) => n.id)).toEqual(["executor:a", "executor:b"]);
    expect(g.edges).toHaveLength(1);
    expect(g.version).toBe(1);
    expect(g.app).toEqual({ name: "app" });
  });

  test("keeps the source of the first duplicate edge", () => {
    const first = { ...edge, source: { file: "a.ts", line: 1 } };
    const second = { ...edge, source: { file: "b.ts", line: 2 } };
    const g = finalizeGraph({ name: "app" }, [], [first, second]);
    expect(g.edges).toEqual([first]);
  });

  test("orders edges by from, to, relation, then origin", () => {
    const e = (
      from: string,
      to: string,
      relation: GraphEdge["relation"],
      origin: GraphEdge["origin"],
    ): GraphEdge => ({
      from,
      to,
      relation,
      origin,
    });
    const g = finalizeGraph(
      { name: "app" },
      [],
      [
        e("b", "x", "read", "code"),
        e("a", "y", "read", "code"),
        e("a", "x", "write", "code"),
        e("a", "x", "read", "config"),
        e("a", "x", "read", "code"),
      ],
    );
    expect(g.edges.map((x) => `${x.from}>${x.to}:${x.relation}:${x.origin}`)).toEqual([
      "a>x:read:code",
      "a>x:read:config",
      "a>x:write:code",
      "a>y:read:code",
      "b>x:read:code",
    ]);
  });
});
