import { runMachine } from "@toiroakr/chisel/runtime";
import { checkMachine } from "@toiroakr/chisel/verification";
import { beforeAll, describe, expect, test } from "vitest";
import {
  buildDeployMachine,
  type DeployMachineConfig,
  keepsFields,
  keepsRecords,
  type MaintenanceMode,
  scriptSlot,
  SHAPES,
  shapeName,
  takesValues,
} from "./test-helpers/migration-deploy-machine";
import {
  DEPLOY_MUTANTS,
  EMPTYING_MUTANTS,
  makeRelax,
  RELAX_MUTATIONS,
  type RelaxMutation,
} from "./test-helpers/migration-deploy-mutants";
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
function failingRelaxPairs(mutation?: RelaxMutation) {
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
    mutants: DEPLOY_MUTANTS,
    ...options,
  });
  return {
    status: report.status,
    mutants: Object.fromEntries(
      (report.mutants ?? []).map((item) => [item.description, item.status]),
    ),
    reasons: Object.fromEntries(
      (report.mutants ?? []).map((item) => [item.description, item.reason ?? ""]),
    ),
  };
}

const SMALL: DeployMachineConfig = { tables: ["A"], maxMigrations: 1, maintenance: MODES };
const FULL: DeployMachineConfig = {
  tables: ["A", "B", "C"],
  maxMigrations: 4,
  maintenance: MODES,
};
const EMPTYING_SMALL: DeployMachineConfig = { ...SMALL, emptyRecords: true };
const EMPTYING_FULL: DeployMachineConfig = { ...FULL, emptyRecords: true };
const SAMPLE = { sampleStarts: 1000, seed: 1 };

describe("deploy flow machine", () => {
  test("a relaxed shape serves a script for every shape before and after a migration", () => {
    expect(failingRelaxPairs()).toEqual({ pairs: 441, failing: 0, first: "" });
  });

  test.each(RELAX_MUTATIONS)("%s leaves a script a shape it cannot use", (mutation) => {
    expect(failingRelaxPairs(mutation).failing).toBeGreaterThan(0);
  });

  test("a migration between two schemas that differ only in an absent table's drawn shape still runs its script", () => {
    const flags = { fp: false, fr: false, fu: false, ex: false, ey: false };
    const machine = buildDeployMachine({
      tables: ["A"],
      maxMigrations: 1,
      maintenance: ["Off"],
      slot: "pair",
    });
    const state = {
      n: 1,
      cp: 0,
      maintenance: "Off",
      step: "Start",
      idx: 0,
      restricted: false,
      fresh: false,
      tables: { A: { here: false, ...flags } },
      records: { A: { rec: false, ...flags } },
      h0: { A: { here: false, shape: "s00000" } },
      h1: { A: { here: false, shape: "s00010" } },
      opt1: false,
    };
    expect(runMachine(machine, state, "advance" as never).state).toMatchObject({ step: "Script" });
  });

  describe("one table with one migration", () => {
    let result: ReturnType<typeof check>;
    beforeAll(() => {
      result = check(SMALL);
    }, 120_000);

    test("keeps every invariant in every reachable state", () => {
      expect(result.status).toBe("held");
    });

    test.each(Object.keys(DEPLOY_MUTANTS))("%s breaks an invariant", (name) => {
      expect(result.mutants[name]).toBe("killed");
    });
  });

  describe("three tables with four migrations", () => {
    let result: ReturnType<typeof check>;
    beforeAll(() => {
      result = check(FULL, SAMPLE);
    }, 240_000);

    test("keep every invariant on a sample of starts", () => {
      expect(result.status).not.toBe("broken");
    });

    test.each(Object.keys(DEPLOY_MUTANTS))(
      "%s breaks an invariant on a sample of starts",
      (name) => {
        expect(result.mutants[name]).toBe("killed");
      },
    );
  });

  describe("a script that empties a table's records, with one table and one migration", () => {
    let result: ReturnType<typeof check>;
    beforeAll(() => {
      result = check(EMPTYING_SMALL, { mutants: EMPTYING_MUTANTS });
    }, 120_000);

    test("keeps every invariant", () => {
      expect(result.status).toBe("held");
    });

    test.each(Object.keys(EMPTYING_MUTANTS))("%s makes records vanish outside a script", (name) => {
      expect(result.mutants[name]).toBe("killed");
      expect(result.reasons[name]).toContain("recordsVanishOnlyWithAScriptOrARecreate");
    });
  });

  describe("a script that empties a table's records, on a sample of starts", () => {
    let result: ReturnType<typeof check>;
    beforeAll(() => {
      result = check(EMPTYING_FULL, { ...SAMPLE, mutants: EMPTYING_MUTANTS });
    }, 240_000);

    test("keeps every invariant", () => {
      expect(result.status).not.toBe("broken");
    });

    test.each(Object.keys(EMPTYING_MUTANTS))("%s makes records vanish outside a script", (name) => {
      expect(result.mutants[name]).toBe("killed");
    });
  });
});
