import { isActive, type RunRecord } from "./run-model";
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
