import { verify } from "@toiroakr/chisel/full";
import { describe, expect, test } from "vitest";
import { decideMigrationRecovery, migrationRecoveryImplementation } from "./recovery-decision";
import { remoteMigrationState } from "./test-helpers/remote-migration-states";

describe("the migration recovery laws", () => {
  test("hold for every state of a namespace's migration records", () => {
    expect(verify(migrationRecoveryImplementation).status).toBe("verified");
  });
});

describe("decideMigrationRecovery", () => {
  test.each([
    ["no record", {}, "none"],
    ["the record of the next migration's steps", { record: 3 }, "resumeOrSettle"],
    ["the record of the next migration's `main` run", { record: 3, kind: "main" }, "settle"],
    ["a record the checkpoint covers", { record: 2, kind: "main" }, "deployOrSync"],
    ["a record that skips past the next migration", { record: 5 }, "restoreRecord"],
    ["a record that cannot be read", { record: "unreadable" }, "restoreRecord"],
  ] as const)("answers %s with %s", (_label, records, way) => {
    expect(decideMigrationRecovery(remoteMigrationState(records)).recordWay).toBe(way);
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
    [
      "another checkpoint next to a record the checkpoint covers",
      { maintenance: 1, record: 2 },
      "deployOrSync",
    ],
    [
      "the current checkpoint while a migration is in progress",
      { maintenance: 2, record: 3 },
      "none",
    ],
  ] as const)("releases maintenance mode recorded at %s", (_label, records, way) => {
    expect(decideMigrationRecovery(remoteMigrationState(records)).maintenanceWay).toBe(way);
  });
});
