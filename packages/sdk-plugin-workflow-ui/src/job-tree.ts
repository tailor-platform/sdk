import type { RunJob } from "./run-model";

export interface TreeJob {
  job: RunJob;
  depth: number;
  /** Id of the job execution that started it, when the run has that one */
  parent: string | undefined;
}

export function jobLabel(job: RunJob): string {
  if (job.kind.type === "wait") return job.kind.key;
  return job.jobName ?? (job.kind.type === "jobFunction" ? job.kind.name : "unknown");
}

/**
 * Order the job executions of a run as the tree of who started what.
 * @param jobs - Job executions in any order
 * @returns Each job followed by the jobs it started, in the order it called them
 */
export function jobTree(jobs: RunJob[]): TreeJob[] {
  const ids = new Set(jobs.map((job) => job.id));
  const parentOf = (job: RunJob) => {
    const parent = job.position?.parentJobExecutionId;
    return parent && ids.has(parent) ? parent : undefined;
  };
  const children = new Map<string | undefined, RunJob[]>();
  for (const job of jobs) {
    const parent = parentOf(job);
    children.set(parent, [...(children.get(parent) ?? []), job]);
  }
  const walk = (parent: string | undefined, depth: number): TreeJob[] =>
    (children.get(parent) ?? [])
      .toSorted((a, b) => (a.position?.callIndex ?? 0) - (b.position?.callIndex ?? 0))
      .flatMap((job) => [{ job, depth, parent }, ...walk(job.id, depth + 1)]);
  return walk(undefined, 0);
}
