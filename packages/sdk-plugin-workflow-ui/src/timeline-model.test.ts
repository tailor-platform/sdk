import { describe, expect, test } from "vitest";
import { formatDuration, timelineRows } from "./timeline-model";
import type { RunJob } from "./run-model";

const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();

const job = (
  id: string,
  start: number,
  end: number | null,
  extra: Partial<RunJob> = {},
): RunJob => ({
  id,
  kind: { type: "jobFunction", name: `fn-${id}` },
  position: null,
  status: end === null ? "RUNNING" : "SUCCESS",
  executionId: `e-${id}`,
  startedAt: at(start),
  finishedAt: end === null ? null : at(end),
  jobName: id,
  ...extra,
});

const child = (parent: string, callIndex: number, depth = 1) => ({
  position: { parentJobExecutionId: parent, callIndex, branchIndex: null, depth },
});

describe("timelineRows", () => {
  test("puts each job under the one that started it, in the order it called them", () => {
    const rows = timelineRows(
      [
        job("second", 3, 4, child("main", 1)),
        job("main", 0, 10),
        job("grandchild", 1, 2, child("first", 0, 2)),
        job("first", 1, 3, child("main", 0)),
      ],
      at(10),
    );

    expect(rows.map((row) => [row.label, row.depth])).toEqual([
      ["main", 0],
      ["first", 1],
      ["grandchild", 2],
      ["second", 1],
    ]);
  });

  test("places each bar within the span of the run, up to now for a job still going", () => {
    const rows = timelineRows([job("main", 0, 4), job("next", 4, null, child("main", 0))], at(8));

    expect(rows.map((row) => [row.offset, row.width, row.durationMs])).toEqual([
      [0, 0.5, 4000],
      [0.5, 0.5, 4000],
    ]);
  });

  test("names a wait by its key", () => {
    const rows = timelineRows(
      [job("w", 0, null, { kind: { type: "wait", key: "approval" }, jobName: undefined })],
      at(1),
    );

    expect(rows[0]).toMatchObject({ label: "approval", wait: true });
  });

  test("draws nothing for a job that has not started", () => {
    const rows = timelineRows(
      [job("main", 0, 2), job("later", 0, null, { startedAt: null })],
      at(2),
    );

    expect(rows[1]).toMatchObject({ width: 0, durationMs: undefined });
  });
});

describe("formatDuration", () => {
  test.each([
    [850, "850 ms"],
    [1500, "1.5 s"],
    [125_000, "2 m 5 s"],
  ])("writes %i ms as %s", (ms, written) => {
    expect(formatDuration(ms)).toBe(written);
  });
});
