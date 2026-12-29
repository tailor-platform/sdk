import { describe, expect, test } from "vitest";
import { buildCatalog } from "./catalog-model";
import type { AppGraph } from "@tailor-platform/sdk/cli";

const job = (name: string, file: string) => ({
  id: `workflowJob:${name}`,
  kind: "workflowJob" as const,
  name,
  source: { file, line: 1 },
});
const workflow = (name: string, mainJob: string) => ({
  id: `workflow:${name}`,
  kind: "workflow" as const,
  name,
  attrs: { mainJob: `workflowJob:${mainJob}` },
});
const start = (from: string, to: string) => ({
  from: `workflowJob:${from}`,
  to: `workflowJob:${to}`,
  relation: "start" as const,
  origin: "code" as const,
});
const graph = (nodes: AppGraph["nodes"], edges: AppGraph["edges"]) =>
  ({ app: { name: "app" }, nodes, edges }) as AppGraph;

describe("buildCatalog", () => {
  test("lists each workflow with the jobs its main job starts, directly or not", () => {
    const catalog = buildCatalog(
      graph(
        [
          workflow("order", "process-order"),
          job("process-order", "workflows/order.ts"),
          job("validate", "workflows/jobs/validate.ts"),
          job("charge", "workflows/jobs/charge.ts"),
        ],
        [start("process-order", "validate"), start("validate", "charge")],
      ),
    );

    expect(catalog).toEqual([
      {
        name: "order",
        mainJob: "process-order",
        jobs: [
          { name: "process-order", file: "workflows/order.ts", starts: ["validate"] },
          { name: "validate", file: "workflows/jobs/validate.ts", starts: ["charge"] },
          { name: "charge", file: "workflows/jobs/charge.ts", starts: [] },
        ],
      },
    ]);
  });

  test("sorts the workflows by name and leaves out jobs no workflow reaches", () => {
    const catalog = buildCatalog(
      graph(
        [
          workflow("b", "main-b"),
          workflow("a", "main-a"),
          job("main-a", "a.ts"),
          job("main-b", "b.ts"),
          job("alone", "alone.ts"),
        ],
        [],
      ),
    );

    expect(catalog.map((entry) => [entry.name, entry.jobs.map((item) => item.name)])).toEqual([
      ["a", ["main-a"]],
      ["b", ["main-b"]],
    ]);
  });

  test("visits a job once when jobs start each other", () => {
    const [entry] = buildCatalog(
      graph(
        [workflow("loop", "ping"), job("ping", "p.ts"), job("pong", "p.ts")],
        [start("ping", "pong"), start("pong", "ping")],
      ),
    );

    expect(entry?.jobs.map((item) => item.name)).toEqual(["ping", "pong"]);
  });

  test("leaves out a workflow whose main job has no source file", () => {
    expect(buildCatalog(graph([workflow("gone", "missing")], []))).toEqual([]);
  });
});
