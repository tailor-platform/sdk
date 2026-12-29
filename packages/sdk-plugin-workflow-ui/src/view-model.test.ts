import { describe, expect, test } from "vitest";
import { formState, missingOutput, timelineEnd } from "./view-model";
import type { RunJob, RunRecord } from "./run-model";

const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();

const job = (start: number, end: number | null): RunJob => ({
  id: "1",
  kind: { type: "jobFunction", name: "fn" },
  position: null,
  status: end === null ? "RUNNING" : "SUCCESS",
  executionId: "e",
  startedAt: at(start),
  finishedAt: end === null ? null : at(end),
});

const run = (extra: Partial<RunRecord>): RunRecord => ({
  id: "r",
  workflow: "orders",
  job: "charge",
  argText: '{"a":1}',
  status: "success",
  startedAt: at(0),
  jobs: [],
  ...extra,
});

const workflow = {
  name: "orders",
  mainJob: "process",
  jobs: [
    { name: "charge", file: "charge.ts", starts: [] },
    { name: "process", file: "process.ts", starts: ["charge"] },
  ],
};

describe("timelineEnd", () => {
  test("follows the clock while the run is waited for", () => {
    expect(timelineEnd(run({ status: "running" }), at(9))).toBe(at(9));
  });

  test("stays at the end of an ended run", () => {
    expect(timelineEnd(run({ finishedAt: at(5) }), at(90))).toBe(at(5));
  });

  test("reaches the last job time seen when the run has no later end", () => {
    const stopped = run({ status: "stopped", finishedAt: at(0), jobs: [job(1, null), job(2, 4)] });
    expect(timelineEnd(stopped, at(90))).toBe(at(4));
  });
});

describe("formState", () => {
  test("starts at the main job with no argument", () => {
    expect(formState({ workflow, chosenJob: undefined, typed: {}, run: undefined })).toStrictEqual({
      job: "process",
      argKey: "orders/process",
      argText: "",
    });
  });

  test("shows the job and argument of the selected run", () => {
    expect(formState({ workflow, chosenJob: undefined, typed: {}, run: run({}) })).toStrictEqual({
      job: "charge",
      argKey: "orders/charge",
      argText: '{"a":1}',
    });
  });

  test("keeps what was typed over the argument of the selected run", () => {
    const typed = { "orders/charge": "" };
    expect(formState({ workflow, chosenJob: undefined, typed, run: run({}) }).argText).toBe("");
  });

  test("goes back to the main job when the chosen job is gone", () => {
    expect(formState({ workflow, chosenJob: "removed", typed: {}, run: undefined }).job).toBe(
      "process",
    );
  });
});

describe("missingOutput", () => {
  test("says there is none once a job has ended", () => {
    expect(missingOutput("Logs", { job: "SUCCESS" })).toBe("No logs.");
  });

  test("does not say there is none while a job is going", () => {
    expect(missingOutput("Logs", { job: "RUNNING" })).toBe(
      "Logs are read once the job finishes or waits.",
    );
  });

  test("says there is none once a run has ended", () => {
    expect(missingOutput("Result", { run: "failed" })).toBe("No result.");
  });

  test("does not say there is none while a run is going", () => {
    expect(missingOutput("Result", { run: "waiting" })).toBe("Result is read when the run ends.");
  });

  test("tells that a run given up on was not read to its end", () => {
    expect(missingOutput("Logs", { run: "stopped" })).toBe(
      "Not read: the run was not followed to its end.",
    );
  });
});
