import { jobLabel, jobTree } from "./job-tree";
import type { RunJob } from "./run-model";

export interface TimelineRow {
  job: RunJob;
  label: string;
  depth: number;
  wait: boolean;
  /** Start of the bar, as a share of the run */
  offset: number;
  /** Length of the bar, as a share of the run */
  width: number;
  durationMs: number | undefined;
}

/**
 * Lay the job executions of a run out over time.
 * @param jobs - Job executions of the run
 * @param now - Time a job still going has reached, as an ISO string
 * @returns One row per job, under the job that started it
 */
export function timelineRows(jobs: RunJob[], now: string): TimelineRow[] {
  const time = (value: string | null) => (value === null ? undefined : Date.parse(value));
  const spans = jobTree(jobs).map(({ job, depth }) => {
    const start = time(job.startedAt);
    const end = start === undefined ? undefined : (time(job.finishedAt) ?? Date.parse(now));
    return { job, depth, start, end };
  });
  const first = Math.min(...spans.flatMap((span) => span.start ?? []));
  const last = Math.max(...spans.flatMap((span) => span.end ?? []));
  const total = Math.max(last - first, 1);
  return spans.map(({ job, depth, start, end }) => {
    const durationMs = start === undefined || end === undefined ? undefined : end - start;
    return {
      job,
      label: jobLabel(job),
      depth,
      wait: job.kind.type === "wait",
      offset: start === undefined ? 0 : (start - first) / total,
      width: durationMs === undefined ? 0 : durationMs / total,
      durationMs,
    };
  });
}

/**
 * Write a duration as people read it.
 * @param ms - Milliseconds
 * @returns Such as `850 ms`, `1.5 s` or `2 m 5 s`
 */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const seconds = Math.round(ms / 1000);
  return `${Math.floor(seconds / 60)} m ${seconds % 60} s`;
}
