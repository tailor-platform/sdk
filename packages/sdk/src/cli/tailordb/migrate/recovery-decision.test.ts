import { describe, expect, test } from "vitest";
import { decideMigrationRecovery, isStaleMigrationInProgress } from "./recovery-decision";
import { remoteMigrationState } from "./test-helpers/remote-migration-states";

const everyState = ([undefined, 2, 3, 5, "unreadable"] as const).flatMap((record) =>
  (["main", "steps"] as const).flatMap((kind) =>
    [undefined, 1, 2].flatMap((maintenance) =>
      [undefined, 2].map((cleanup) => ({ record, kind, maintenance, cleanup })),
    ),
  ),
);

function brokenPromises(records: (typeof everyState)[number]): string[] {
  const answer = decideMigrationRecovery(remoteMigrationState(records));
  const suggestsDeploy =
    answer.recordWay === "resumeOrSettle" ||
    answer.recordWay === "deploy" ||
    answer.maintenanceWay === "deploy" ||
    answer.maintenanceWay === "deployOrSync";
  const suggestsSettle = answer.recordWay === "resumeOrSettle" || answer.recordWay === "settle";
  const promises = {
    "a suggested deploy is accepted": !suggestsDeploy || answer.deploy === "accepted",
    "a suggested resolve --rollback or --complete is accepted":
      !suggestsSettle || answer.settle === "accepted",
    "a suggested resolve --maintenance is accepted":
      answer.maintenanceWay !== "resolve" || answer.maintenance === "accepted",
    "a suggested sync is accepted":
      answer.maintenanceWay !== "deployOrSync" || answer.sync === "accepted",
    "an in-progress record has a way out":
      records.record === undefined || answer.recordWay !== "none",
    "a maintenance mode record has a way out":
      records.maintenance === undefined ||
      answer.maintenanceWay !== "none" ||
      answer.recordWay !== "none",
  };
  return Object.entries(promises).flatMap(([promise, kept]) => (kept ? [] : [promise]));
}

describe("decideMigrationRecovery", () => {
  test.each([
    ["no record", {}, "none"],
    ["the record of the next migration's steps", { record: 3 }, "resumeOrSettle"],
    ["the record of the next migration's `main` run", { record: 3, kind: "main" }, "settle"],
    ["a record the checkpoint covers", { record: 2, kind: "main" }, "deploy"],
    ["a record that skips past the next migration", { record: 5 }, "restoreRecord"],
    ["a record that cannot be read", { record: "unreadable" }, "restoreRecord"],
  ] as const)("answers %s with %s", (_label, records, way) => {
    expect(decideMigrationRecovery(remoteMigrationState(records)).recordWay).toBe(way);
  });

  test("keeps every suggestion it makes, whatever the namespace records", () => {
    const broken = everyState
      .map((records) => ({ records, broken: brokenPromises(records) }))
      .filter((state) => state.broken.length > 0);

    expect(broken).toEqual([]);
  });

  test.each([
    ["no record", {}, "accepted", "accepted", "notInProgress"],
    ["the next migration's steps", { record: 3 }, "accepted", "refused", "accepted"],
    [
      "the next migration's `main` run",
      { record: 3, kind: "main" },
      "refused",
      "refused",
      "accepted",
    ],
    ["a record the checkpoint covers", { record: 2 }, "accepted", "refused", "notInProgress"],
    ["a record past the next migration", { record: 5 }, "refused", "refused", "detached"],
    ["a record that cannot be read", { record: "unreadable" }, "refused", "refused", "unreadable"],
  ] as const)("says what %s lets through", (_label, records, deploy, sync, settle) => {
    expect(decideMigrationRecovery(remoteMigrationState(records))).toMatchObject({
      deploy,
      sync,
      settle,
    });
  });

  test("counts a namespace without a checkpoint from 0000", () => {
    const state = remoteMigrationState({ checkpoint: null, record: 1, maintenance: 0 });

    expect(decideMigrationRecovery(state)).toMatchObject({
      recordWay: "resumeOrSettle",
      maintenance: "inProgress",
    });
  });

  test.each([
    ["the current checkpoint", { maintenance: 2 }, "resolve"],
    [
      "the current checkpoint with a table left to delete",
      { maintenance: 2, cleanup: 2 },
      "deploy",
    ],
    ["another checkpoint", { maintenance: 1 }, "deployOrSync"],
    ["another checkpoint next to a record sync refuses", { maintenance: 1, record: 2 }, "deploy"],
    [
      "the current checkpoint while a migration is in progress",
      { maintenance: 2, record: 3 },
      "none",
    ],
  ] as const)("releases maintenance mode recorded at %s", (_label, records, way) => {
    expect(decideMigrationRecovery(remoteMigrationState(records)).maintenanceWay).toBe(way);
  });
});

describe("isStaleMigrationInProgress", () => {
  test.each([
    ["the checkpoint already covers the migration", { checkpoint: 3, record: 3 }, true],
    ["the checkpoint moved past the migration", { checkpoint: 4, record: 3 }, true],
    ["the migration is the next one", { checkpoint: 2, record: 3 }, false],
    ["no checkpoint was recorded", { checkpoint: null, record: 3 }, false],
    ["nothing is in progress", { checkpoint: 3 }, false],
  ])("%s", (_label, records, expected) => {
    expect(isStaleMigrationInProgress(remoteMigrationState(records))).toBe(expected);
  });
});
