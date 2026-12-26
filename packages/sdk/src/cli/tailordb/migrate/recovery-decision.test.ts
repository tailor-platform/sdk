import { describe, expect, test } from "vitest";
import { decideMigrationRecovery } from "./recovery-decision";
import { remoteMigrationState } from "./test-helpers/remote-migration-states";

describe("decideMigrationRecovery", () => {
  test.each([
    ["no record", {}, "none"],
    ["the next migration", { record: 3 }, "next"],
    ["the first migration without a checkpoint", { checkpoint: null, record: 1 }, "next"],
    ["a migration the checkpoint reaches", { record: 2 }, "covered"],
    ["a migration the checkpoint moved past", { record: 1 }, "covered"],
    ["a migration past the next one", { record: 5 }, "detached"],
    ["an unreadable record", { record: "unreadable" }, "unreadable"],
  ] as const)("classifies %s", (_label, records, record) => {
    expect(decideMigrationRecovery(remoteMigrationState(records)).record).toBe(record);
  });

  test.each([
    ["the current checkpoint", { maintenance: 2 }, "resolve"],
    ["a checkpoint with a table left to delete", { maintenance: 2, cleanup: 2 }, "deploy"],
    ["another checkpoint", { maintenance: 1 }, "deployOrSync"],
    ["another checkpoint next to a leftover record", { maintenance: 1, record: 2 }, "deploy"],
    ["a checkpoint while a migration is in progress", { maintenance: 2, record: 3 }, "none"],
  ] as const)("releases maintenance mode recorded at %s", (_label, records, way) => {
    expect(decideMigrationRecovery(remoteMigrationState(records)).maintenanceWay).toBe(way);
  });
});
