import * as fs from "node:fs";
import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { beforeEach, describe, expect, test } from "vitest";
import { createHistory } from "./history";
import { applyRunEvent, newRun } from "./run-model";

const run = (id: string, startedAt = `2026-01-01T00:00:0${id}.000Z`) =>
  newRun({ id, workflow: "order", job: "main", argText: "{}", now: startedAt });

describe("createHistory", () => {
  let dir: string;
  beforeEach(() => {
    dir = tempDirForTest("workflow-history-");
  });

  test("starts empty when nothing was saved", () => {
    expect(createHistory(path.join(dir, "none")).load()).toEqual([]);
  });

  test("reads back the saved runs, newest first", () => {
    const history = createHistory(dir);
    history.save(applyRunEvent(run("1"), { type: "stopped", now: "2026-01-01T00:01:00.000Z" }));
    history.save(applyRunEvent(run("2"), { type: "stopped", now: "2026-01-01T00:01:00.000Z" }));

    expect(
      createHistory(dir)
        .load()
        .map((entry) => entry.id),
    ).toEqual(["2", "1"]);
  });

  test("marks a run left active by an earlier process as stopped", () => {
    createHistory(dir).save(run("1"));

    expect(createHistory(dir).load()[0]?.status).toBe("stopped");
  });

  test("keeps only the newest runs", () => {
    const history = createHistory(dir, { limit: 2 });
    for (const id of ["1", "2", "3"]) history.save(run(id));

    expect(history.load().map((entry) => entry.id)).toEqual(["3", "2"]);
    expect(fs.readdirSync(dir)).toHaveLength(2);
  });

  test("skips a file it cannot read", () => {
    createHistory(dir).save(run("1"));
    fs.writeFileSync(path.join(dir, "broken.json"), "{");

    expect(
      createHistory(dir)
        .load()
        .map((entry) => entry.id),
    ).toEqual(["1"]);
  });
});
