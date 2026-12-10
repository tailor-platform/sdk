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

const ROLLBACK_MUTANTS = Object.keys(DEPLOY_MUTANTS).filter((name) => name.startsWith("rollback-"));
const STEADY_MUTANTS = Object.keys(DEPLOY_MUTANTS).filter((name) => !name.startsWith("rollback-"));

function check(
  config: DeployMachineConfig,
  options: Parameters<typeof checkMachine>[1] = {},
  mutants: Record<string, Record<string, unknown>> = Object.fromEntries(
    Object.entries(DEPLOY_MUTANTS).filter(([name]) =>
      config.failure ? name.startsWith("rollback-") : !name.startsWith("rollback-"),
    ),
  ),
) {
  const report = checkMachine(deploySpecification(config), {
    maxStates: 10_000_000,
    mutants,
    ...options,
  });
  return {
    status: report.status,
    lastCommand: report.counterexample?.commands.at(-1)?.op,
    mutants: Object.fromEntries(
      (report.mutants ?? []).map((item) => [item.description, item.status]),
    ),
  };
}

const SMALL: DeployMachineConfig = { tables: ["A"], maxMigrations: 1, maintenance: MODES };
const FULL: DeployMachineConfig = {
  tables: ["A", "B", "C"],
  maxMigrations: 4,
  maintenance: MODES,
};
const FAILING_SMALL: DeployMachineConfig = { ...SMALL, failure: true };
const FAILING_FULL: DeployMachineConfig = { ...FULL, failure: true };
const SAMPLE = { sampleStarts: 1000, seed: 1 };

describe("deploy flow machine", () => {
  test("a relaxed shape serves a script for every shape before and after a migration", () => {
    expect(failingRelaxPairs()).toEqual({ pairs: 441, failing: 0, first: "" });
  });

  test.each(RELAX_MUTATIONS)("%s leaves a script a shape it cannot use", (mutation) => {
    expect(failingRelaxPairs(mutation).failing).toBeGreaterThan(0);
  });

  describe("a pending migration without a script", () => {
    const flags = { fp: false, fr: false, fu: false, ex: false, ey: false };
    const machine = buildDeployMachine({
      tables: ["A"],
      maxMigrations: 1,
      maintenance: ["Off"],
      slot: "pair",
    });
    const startWith = (before: string, after: string, opt1: boolean) => ({
      n: 1,
      cp: 0,
      maintenance: "Off",
      step: "Start",
      idx: 0,
      restricted: false,
      fresh: false,
      tables: { A: { here: true, ...flags } },
      records: { A: { rec: true, ...flags } },
      h0: { A: { here: true, shape: before } },
      h1: { A: { here: true, shape: after } },
      opt1,
    });
    const BREAKING = ["s10000", "s11000"] as const;
    const advance = (state: ReturnType<typeof startWith>) =>
      runMachine(machine, state, "advance" as never).state;

    test("is refused when it breaks the schema, leaving tables and records as they were", () => {
      const state = startWith(...BREAKING, false);
      expect(advance(state)).toMatchObject({
        step: "Refused",
        tables: state.tables,
        records: state.records,
      });
    });

    test("runs its script when it breaks the schema and has one", () => {
      expect(advance(startWith(...BREAKING, true))).toMatchObject({ step: "Script" });
    });

    test("commits without a script when the schema is the same", () => {
      expect(advance(startWith("s00000", "s00000", false))).toMatchObject({ step: "Commit" });
    });
  });

  describe("one table with one migration", () => {
    let result: ReturnType<typeof check>;
    beforeAll(() => {
      result = check(SMALL);
    }, 120_000);

    test("keeps every invariant in every reachable state", () => {
      expect(result.status).toBe("held");
    });

    test.each(STEADY_MUTANTS)("%s breaks an invariant", (name) => {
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

    test.each(STEADY_MUTANTS)("%s breaks an invariant on a sample of starts", (name) => {
      expect(result.mutants[name]).toBe("killed");
    });
  });

  describe("a script that fails and rolls the migration back", () => {
    test("keeps every invariant with one table and one migration", { timeout: 120_000 }, () => {
      expect(check(FAILING_SMALL).status).toBe("held");
    });

    test(
      "leaves records unreadable when the rollback drops an enum value they hold, until it stops narrowing the enum",
      { timeout: 120_000 },
      () => {
        const report = check({ ...FAILING_SMALL, strictRollback: true }, {}, {});
        expect(report.status).toBe("broken");
        expect(report.lastCommand).toBe("fail");
      },
    );

    test("keeps every invariant on a sample of starts", { timeout: 120_000 }, () => {
      expect(check(FAILING_FULL, SAMPLE).status).not.toBe("broken");
    });

    test.each(ROLLBACK_MUTANTS)(
      "%s breaks an invariant with one table and one migration",
      { timeout: 120_000 },
      (name) => {
        expect(check(FAILING_SMALL).mutants[name]).toBe("killed");
      },
    );
  });
});
