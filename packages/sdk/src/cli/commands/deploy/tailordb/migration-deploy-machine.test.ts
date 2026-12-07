import { checkMachine } from "@toiroakr/chisel/verification";
import { describe, expect, test } from "vitest";
import {
  type DeployMachineConfig,
  keepsFields,
  keepsRecords,
  makeRelax,
  type MaintenanceMode,
  EMPTYING_MUTATIONS,
  FAILURE_MUTATIONS,
  type Mutation,
  MUTATIONS,
  RELAX_MUTATIONS,
  scriptSlot,
  SHAPES,
  shapeName,
  takesValues,
} from "./test-helpers/migration-deploy-machine";
import { deploySpecification } from "./test-helpers/migration-deploy-spec";

const MODES: readonly MaintenanceMode[] = ["DuringMigrations", "DuringDeploy", "Off"];

const ABSENT = { here: false, fp: false, fr: false, fu: false, ex: false, ey: false };
const SLOTS = [ABSENT, ...SHAPES.map((shape) => ({ here: true, ...shape }))];

/**
 * Count the (before, after) pairs of table slots whose script-time shape a script cannot use: one it
 * cannot read the records of the schema before the migration from, or write the values of the schema
 * after it to.
 * @param mutation - A change to the relaxed shape, or none
 * @returns How many of the pairs fail, and the first failing pair
 */
function failingRelaxPairs(mutation?: Mutation) {
  const relax = makeRelax(mutation);
  let failing = 0;
  let first = "";
  for (const before of SLOTS) {
    for (const after of SLOTS) {
      const shown = scriptSlot(relax, before, after);
      const reads =
        !before.here || (shown.here && keepsFields(shown, before) && keepsRecords(shown, before));
      const writes = !after.here || (shown.here && takesValues(shown, after));
      if (reads && writes) continue;
      failing++;
      first ||= `before ${before.here ? shapeName(before) : "absent"}, after ${after.here ? shapeName(after) : "absent"}`;
    }
  }
  return { pairs: SLOTS.length ** 2, failing, first };
}

function check(config: DeployMachineConfig, options: Parameters<typeof checkMachine>[1] = {}) {
  const report = checkMachine(deploySpecification(config), {
    maxStates: 10_000_000,
    ...options,
  });
  return { status: report.status, states: report.states, reason: report.counterexample?.reason };
}

const SMALL: DeployMachineConfig = { tables: ["A"], maxMigrations: 1, maintenance: MODES };
const FULL: DeployMachineConfig = {
  tables: ["A", "B", "C"],
  maxMigrations: 4,
  maintenance: MODES,
};
const EMPTYING_SMALL: DeployMachineConfig = { ...SMALL, emptyRecords: true };
const EMPTYING_FULL: DeployMachineConfig = { ...FULL, emptyRecords: true };
const FAILING_SMALL: DeployMachineConfig = { ...EMPTYING_SMALL, failure: true };
const FAILING_FULL: DeployMachineConfig = { ...EMPTYING_FULL, failure: true };
const SAMPLE = { sampleStarts: 1000, seed: 1 };

describe("deploy flow machine", () => {
  test("a relaxed shape serves a script for every shape before and after a migration", () => {
    expect(failingRelaxPairs()).toEqual({ pairs: 441, failing: 0, first: "" });
  });

  test.each(RELAX_MUTATIONS)("%s leaves a script a shape it cannot use", (mutation) => {
    expect(failingRelaxPairs(mutation).failing).toBeGreaterThan(0);
  });

  test("one table with one migration keeps every invariant in every reachable state", () => {
    expect(check(SMALL).status).toBe("held");
  });

  test.each(MUTATIONS)("%s breaks an invariant of one table with one migration", (mutation) => {
    expect(check({ ...SMALL, mutation }).status).toBe("broken");
  });

  test(
    "three tables with four migrations keep every invariant on a sample of starts",
    { timeout: 120_000 },
    () => {
      expect(check(FULL, SAMPLE).status).not.toBe("broken");
    },
  );

  test.each(MUTATIONS)(
    "%s breaks an invariant on a sample of starts",
    { timeout: 120_000 },
    (mutation) => {
      expect(check({ ...FULL, mutation }, SAMPLE).status).toBe("broken");
    },
  );

  test(
    "a script that empties a table's records keeps every invariant with one table and one migration",
    { timeout: 120_000 },
    () => {
      expect(check(EMPTYING_SMALL).status).toBe("held");
    },
  );

  test.each(EMPTYING_MUTATIONS)(
    "%s makes records vanish outside a script with one table and one migration",
    { timeout: 120_000 },
    (mutation) => {
      const report = check({ ...EMPTYING_SMALL, mutation });
      expect(report.status).toBe("broken");
      expect(report.reason).toContain("recordsVanishOnlyWithAScriptOrARecreate");
    },
  );

  test(
    "a script that empties a table's records keeps every invariant on a sample of starts",
    { timeout: 120_000 },
    () => {
      expect(check(EMPTYING_FULL, SAMPLE).status).not.toBe("broken");
    },
  );

  test.each(EMPTYING_MUTATIONS)(
    "%s makes records vanish outside a script on a sample",
    { timeout: 120_000 },
    (mutation) => {
      expect(check({ ...EMPTYING_FULL, mutation }, SAMPLE).status).toBe("broken");
    },
  );

  test(
    "a script that fails and rolls the migration back keeps every invariant with one table and one migration",
    { timeout: 120_000 },
    () => {
      expect(check(FAILING_SMALL).status).toBe("held");
    },
  );

  test(
    "a rollback to a shape that drops an enum value the records hold leaves them unreadable until it stops narrowing the enum",
    { timeout: 120_000 },
    () => {
      const report = check({ ...FAILING_SMALL, strictRollback: true });
      expect(report.status).toBe("broken");
      expect(report.reason).toContain("tablesKeepRecords");
    },
  );

  test.each([
    ["rollback-ignores-conflict", "rollbackLeavesATableOnlyWhereRecordsConflict"],
    ["rollback-never-restores", "rollbackRestoresWhatTheRecordsAllow"],
    ["rollback-keeps-dropped-records", "rollbackDropsTheRecordsOfADroppedTable"],
    ["rollback-empties-kept-records", "rollbackKeepsRecordsOfKeptTables"],
    ["rollback-empties-written-records", "rollbackKeepsRecordsOfKeptTables"],
  ] as const)(
    "%s breaks %s with one table and one migration",
    { timeout: 120_000 },
    (mutation, invariant) => {
      const report = check({ ...FAILING_SMALL, mutation });
      expect(report.status).toBe("broken");
      expect(report.reason).toContain(invariant);
    },
  );

  test(
    "a script that fails and rolls the migration back keeps every invariant on a sample of starts",
    { timeout: 120_000 },
    () => {
      expect(check(FAILING_FULL, SAMPLE).status).not.toBe("broken");
    },
  );

  test.each(FAILURE_MUTATIONS)(
    "%s breaks an invariant of a failed script on a sample of starts",
    { timeout: 120_000 },
    (mutation) => {
      expect(check({ ...FAILING_FULL, mutation }, SAMPLE).status).toBe("broken");
    },
  );
});
