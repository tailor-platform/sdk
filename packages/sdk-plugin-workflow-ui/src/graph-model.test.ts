import { describe, expect, test } from "vitest";
import { INPUT_KEY, planGraph, runGraph } from "./graph-model";
import type { CatalogWorkflow } from "./catalog-model";
import type { RunJob } from "./run-model";

const workflow: CatalogWorkflow = {
  name: "order",
  mainJob: "main",
  jobs: [
    { name: "main", file: "a.ts", starts: ["validate", "charge"] },
    { name: "validate", file: "a.ts", starts: ["charge"] },
    { name: "charge", file: "a.ts", starts: [] },
  ],
};

const job = (
  id: string,
  parent: string | null,
  callIndex = 0,
  extra: Partial<RunJob> = {},
): RunJob => ({
  id,
  kind: { type: "jobFunction", name: `fn-${id}` },
  position: parent
    ? { parentJobExecutionId: parent, callIndex, branchIndex: null, depth: 1 }
    : null,
  status: "SUCCESS",
  executionId: `e-${id}`,
  startedAt: null,
  finishedAt: null,
  jobName: id,
  ...extra,
});

describe("planGraph", () => {
  test("shows the argument flowing into the chosen job and on to the jobs it starts", () => {
    const graph = planGraph(workflow, "main");

    expect(graph.nodes.map((node) => [node.label, node.column, node.row])).toEqual([
      ["Argument", 0, 0],
      ["main", 1, 0],
      ["validate", 2, 0],
      ["charge", 2, 1],
    ]);
    expect(graph.edges).toEqual([
      { from: INPUT_KEY, to: "main" },
      { from: "main", to: "validate" },
      { from: "main", to: "charge" },
      { from: "validate", to: "charge" },
    ]);
  });

  test("shows only what the chosen job reaches", () => {
    expect(planGraph(workflow, "validate").nodes.map((node) => node.label)).toEqual([
      "Argument",
      "validate",
      "charge",
    ]);
  });
});

describe("runGraph", () => {
  test("shows one node per job the run made, with the waits, each under its caller", () => {
    const graph = runGraph([
      job("main", null),
      job("b", "main", 1),
      job("a", "main", 0),
      job("w", "a", 0, { kind: { type: "wait", key: "approval" }, jobName: undefined }),
    ]);

    expect(graph.nodes.map((node) => [node.label, node.column, node.row, node.kind])).toEqual([
      ["Argument", 0, 0, "input"],
      ["main", 1, 0, "job"],
      ["a", 2, 0, "job"],
      ["approval", 3, 0, "wait"],
      ["b", 2, 1, "job"],
    ]);
    expect(graph.edges).toEqual([
      { from: INPUT_KEY, to: "main" },
      { from: "main", to: "a" },
      { from: "a", to: "w" },
      { from: "main", to: "b" },
    ]);
  });
});

describe("planGraph with a job named like the argument node", () => {
  test("keeps their keys apart", () => {
    const graph = planGraph(
      { name: "w", mainJob: "input", jobs: [{ name: "input", file: "w.ts", starts: [] }] },
      "input",
    );

    expect(new Set(graph.nodes.map((node) => node.key)).size).toBe(2);
  });
});
