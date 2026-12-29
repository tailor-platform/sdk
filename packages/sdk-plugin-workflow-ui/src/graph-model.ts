import { jobLabel, jobTree } from "./job-tree";
import type { CatalogWorkflow } from "./catalog-model";
import type { RunJob } from "./run-model";

// A job name cannot hold a space, so no job takes this key.
export const INPUT_KEY = "the argument";

interface GraphNodeBox {
  /** Job name before a run, job execution id in a run */
  key: string;
  label: string;
  kind: "input" | "job" | "wait";
  column: number;
  row: number;
}

export interface Graph {
  nodes: GraphNodeBox[];
  edges: { from: string; to: string }[];
}

function place(nodes: Omit<GraphNodeBox, "row">[]): GraphNodeBox[] {
  const rows = new Map<number, number>();
  return nodes.map((node) => {
    const row = rows.get(node.column) ?? 0;
    rows.set(node.column, row + 1);
    return { ...node, row };
  });
}

const input = { key: INPUT_KEY, label: "Argument", kind: "input" as const, column: 0 };

/**
 * Draw what a run of a job would reach, from the code alone.
 * @param workflow - Workflow the job belongs to
 * @param job - Job the run would start with
 * @returns The argument, the job and the jobs it reaches, one column per step
 */
export function planGraph(workflow: CatalogWorkflow, job: string): Graph {
  const byName = new Map(workflow.jobs.map((entry) => [entry.name, entry]));
  const columns = new Map([[job, 1]]);
  for (const [name, column] of columns) {
    for (const next of byName.get(name)?.starts ?? []) {
      if (!columns.has(next)) columns.set(next, column + 1);
    }
  }
  const nodes = [...columns].map(([name, column]) => ({
    key: name,
    label: name,
    kind: "job" as const,
    column,
  }));
  const edges = [...columns.keys()].flatMap((name) =>
    (byName.get(name)?.starts ?? []).map((to) => ({ from: name, to })),
  );
  return { nodes: place([input, ...nodes]), edges: [{ from: INPUT_KEY, to: job }, ...edges] };
}

/**
 * Draw what a run did: each job execution and wait, under the job that made it.
 * @param jobs - Job executions of the run
 * @returns The argument and one node per execution, one column per depth
 */
export function runGraph(jobs: RunJob[]): Graph {
  const tree = jobTree(jobs);
  const nodes = tree.map(({ job, depth }) => ({
    key: job.id,
    label: jobLabel(job),
    kind: job.kind.type === "wait" ? ("wait" as const) : ("job" as const),
    column: depth + 1,
  }));
  return {
    nodes: place([input, ...nodes]),
    edges: tree.map(({ job, parent }) => ({ from: parent ?? INPUT_KEY, to: job.id })),
  };
}
