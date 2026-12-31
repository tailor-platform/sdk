import { isActive, type RunRecord, type RunStatus } from "./run-model";
import type { CatalogWorkflow } from "./catalog-model";

/**
 * Time the timeline of a run reaches to.
 * @param run - Run shown
 * @param now - Current time, as an ISO string
 * @returns The current time while the run is waited for, otherwise the last time known of it
 */
export function timelineEnd(run: RunRecord, now: string): string {
  if (isActive(run)) return now;
  const times = [
    run.finishedAt ?? run.startedAt,
    ...run.jobs.flatMap((job) => [job.startedAt, job.finishedAt].filter((time) => time !== null)),
  ];
  return new Date(Math.max(...times.map((time) => Date.parse(time)))).toISOString();
}

const ENDED_JOB = new Set(["SUCCESS", "FAILED", "CANCELED"]);

/**
 * What to say where a job or run has no logs or result.
 * @param label - `Logs` or `Result`
 * @param of - Status of the job or the run
 * @returns That there is none, or why none was read
 */
export function missingOutput(
  label: "Logs" | "Result",
  of: { job: string } | { run: RunStatus },
): string {
  const none = `No ${label.toLowerCase()}.`;
  if ("job" in of) {
    return ENDED_JOB.has(of.job)
      ? none
      : `${label} ${verb(label)} read once the job finishes or waits.`;
  }
  if (of.run === "success" || of.run === "failed") return none;
  if (of.run === "stopped" || of.run === "error") {
    return "Not read: the run was not followed to its end.";
  }
  return `${label} ${verb(label)} read when the run ends.`;
}

const verb = (label: "Logs" | "Result") => (label === "Logs" ? "are" : "is");

interface FormStateParams {
  workflow: CatalogWorkflow;
  chosenJob: string | undefined;
  /** Arguments typed so far, by `<workflow>/<job>` */
  typed: Record<string, string>;
  run: RunRecord | undefined;
}

interface FormState {
  job: string;
  argKey: string;
  argText: string;
}

/**
 * What the run form shows.
 * @param params - Shown workflow, choices made in the page and the selected run
 * @returns The job to start with and its argument
 */
export function formState(params: FormStateParams): FormState {
  const { workflow, chosenJob, typed, run } = params;
  const wanted = chosenJob ?? run?.job;
  const job = workflow.jobs.find((entry) => entry.name === wanted)?.name ?? workflow.mainJob;
  const argKey = `${workflow.name}/${job}`;
  return { job, argKey, argText: typed[argKey] ?? (run?.job === job ? run.argText : "") };
}
