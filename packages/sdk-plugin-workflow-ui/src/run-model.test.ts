import { describe, expect, test } from "vitest";
import { applyRunEvent, newRun, type RunJob, type RunRecord } from "./run-model";

const started: RunRecord = newRun({
  id: "1",
  workflow: "order",
  job: "process-order",
  argText: "{}",
  profile: "dev",
  now: "2026-01-01T00:00:00.000Z",
});

const jobRow = (status: string, extra: Partial<RunJob> = {}): RunJob => ({
  id: "j1",
  kind: { type: "jobFunction", name: "fn" },
  position: null,
  status,
  executionId: "e1",
  startedAt: "2026-01-01T00:00:01.000Z",
  finishedAt: null,
  jobName: "process-order",
  ...extra,
});

const now = "2026-01-01T00:00:05.000Z";

describe("applyRunEvent", () => {
  test("starts as bundling", () => {
    expect(started.status).toBe("bundling");
  });

  test("is running once the run has started, keeping its ids", () => {
    const run = applyRunEvent(started, {
      type: "started",
      runId: "r1",
      executionId: "x1",
      workspaceId: "w1",
      now,
    });

    expect(run).toMatchObject({
      status: "running",
      runId: "r1",
      executionId: "x1",
      workspaceId: "w1",
    });
  });

  test("is waiting while a job waits to be resolved, and running again afterwards", () => {
    const waiting = applyRunEvent(started, { type: "jobs", jobs: [jobRow("WAITING")], now });
    expect(waiting.status).toBe("waiting");

    const resumed = applyRunEvent(waiting, { type: "jobs", jobs: [jobRow("RUNNING")], now });
    expect(resumed.status).toBe("running");
  });

  test.each([
    [true, "success"],
    [false, "failed"],
  ])("ends as %s gives %s, with what the run returned", (success, status) => {
    const run = applyRunEvent(started, {
      type: "finished",
      success,
      result: '{"ok":true}',
      logs: "done",
      jobs: [jobRow("SUCCESS")],
      now,
    });

    expect(run).toMatchObject({ status, result: '{"ok":true}', logs: "done", finishedAt: now });
  });

  test("keeps the jobs seen while running when the finished run lists none", () => {
    const running = applyRunEvent(started, { type: "jobs", jobs: [jobRow("RUNNING")], now });

    const run = applyRunEvent(running, {
      type: "finished",
      success: true,
      result: "",
      logs: "",
      jobs: [],
      now,
    });

    expect(run.jobs).toHaveLength(1);
  });

  test("ends as error with the reason and what to do about it", () => {
    const run = applyRunEvent(started, {
      type: "error",
      message: "No machine user.",
      suggestion: "Set one.",
      now,
    });

    expect(run).toMatchObject({
      status: "error",
      error: "No machine user.",
      suggestion: "Set one.",
      finishedAt: now,
    });
  });

  test("ends as stopped, keeping what was last seen", () => {
    const waiting = applyRunEvent(started, { type: "jobs", jobs: [jobRow("WAITING")], now });

    const run = applyRunEvent(waiting, { type: "stopped", now });

    expect(run).toMatchObject({ status: "stopped", finishedAt: now });
    expect(run.jobs[0]?.status).toBe("WAITING");
  });

  test("ignores what arrives after the run has ended", () => {
    const stopped = applyRunEvent(started, { type: "stopped", now });

    expect(applyRunEvent(stopped, { type: "jobs", jobs: [jobRow("RUNNING")], now })).toBe(stopped);
  });
});
