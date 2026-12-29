export type RunStatus =
  | "bundling"
  | "running"
  | "waiting"
  | "success"
  | "failed"
  | "stopped"
  | "error";

export interface RunJob {
  id: string;
  kind: { type: "jobFunction"; name: string } | { type: "wait"; key: string } | { type: "unknown" };
  position: {
    parentJobExecutionId: string | null;
    callIndex: number | null;
    branchIndex: number | null;
    depth: number;
  } | null;
  status: string;
  executionId: string;
  startedAt: string | null;
  finishedAt: string | null;
  jobName?: string | undefined;
  logs?: string | undefined;
  result?: string | undefined;
  arg?: string | undefined;
}

export interface RunRecord {
  id: string;
  workflow: string;
  /** Job the run started with */
  job: string;
  argText: string;
  profile?: string | undefined;
  status: RunStatus;
  startedAt: string;
  finishedAt?: string | undefined;
  runId?: string | undefined;
  executionId?: string | undefined;
  workspaceId?: string | undefined;
  jobs: RunJob[];
  result?: string | undefined;
  logs?: string | undefined;
  error?: string | undefined;
  suggestion?: string | undefined;
}

export type RunEvent = { now: string } & (
  | { type: "started"; runId: string; executionId: string; workspaceId: string }
  | { type: "jobs"; jobs: RunJob[] }
  | {
      type: "finished";
      success: boolean;
      result: string;
      logs: string;
      error?: string | undefined;
      jobs: RunJob[];
    }
  | { type: "error"; message: string; suggestion?: string | undefined }
  | { type: "stopped" }
);

interface NewRunParams {
  id: string;
  workflow: string;
  job: string;
  argText: string;
  profile?: string | undefined;
  now: string;
}

/**
 * Whether the run is still being waited for.
 * @param run - Run record
 * @returns True until the run ends or the wait for it is given up
 */
export function isActive(run: RunRecord): boolean {
  return run.status === "bundling" || run.status === "running" || run.status === "waiting";
}

/**
 * Record a run that is about to be made.
 * @param params - What is run
 * @returns The record before anything happened
 */
export function newRun(params: NewRunParams): RunRecord {
  const { now, ...what } = params;
  return { ...what, status: "bundling", startedAt: now, jobs: [] };
}

/**
 * Add what happened to a run to its record.
 * @param run - Record so far
 * @param event - What happened
 * @returns The new record; the same one once the run has ended
 */
export function applyRunEvent(run: RunRecord, event: RunEvent): RunRecord {
  if (!isActive(run)) return run;
  switch (event.type) {
    case "started": {
      const { runId, executionId, workspaceId } = event;
      return { ...run, status: "running", runId, executionId, workspaceId };
    }
    case "jobs": {
      const waiting = event.jobs.some((job) => job.status === "WAITING");
      return { ...run, status: waiting ? "waiting" : "running", jobs: event.jobs };
    }
    case "finished":
      return {
        ...run,
        status: event.success ? "success" : "failed",
        finishedAt: event.now,
        result: event.result,
        logs: event.logs,
        error: event.error,
        jobs: event.jobs.length > 0 ? event.jobs : run.jobs,
      };
    case "error":
      return {
        ...run,
        status: "error",
        finishedAt: event.now,
        error: event.message,
        suggestion: event.suggestion,
      };
    case "stopped":
      return { ...run, status: "stopped", finishedAt: event.now };
  }
}
