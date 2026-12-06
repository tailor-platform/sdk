// oxlint-disable typescript/no-explicit-any, typescript/no-non-null-assertion -- A chisel expression over fields named at run time has no static type.
import { invariant, specifyMachine } from "@toiroakr/chisel/verification";
import {
  buildDeployMachine,
  type DeployMachineConfig,
  keepsFields,
  keepsRecords,
  SHAPE_KEYS,
  SHAPES,
  shapeName,
  takesValues,
} from "./migration-deploy-machine";

const readShape = (state: any) =>
  Object.fromEntries(SHAPE_KEYS.map((key) => [key, state[key].$eq(true)])) as any;
const all = (values: any[]) =>
  values.reduce((a, b) => (a === true ? b : b === true ? a : a.$and(b)));
const implies = (a: any, b: any) => a.$not().$or(b);

const decodeHistory = (state: any, slot: "enum" | "pair") => {
  const names = (key: string) => SHAPES.filter((shape) => (shape as any)[key]).map(shapeName);
  const shape = slot === "pair" ? state.shape : state;
  const field = (key: string) =>
    names(key)
      .map((name) => shape.$eq(name))
      .reduce((a: any, b: any) => a.$or(b));
  return {
    here: slot === "pair" ? state.here.$eq(true) : state.$ne("absent"),
    ...Object.fromEntries(SHAPE_KEYS.map((key) => [key, field(key)])),
  } as any;
};

/**
 * What the deploy flow must keep at each step, from the user docs: a migration script reads the
 * records of the schema before the migration and writes the values of the schema after it, and no
 * step gives a table a shape its records violate.
 * @param config - The machine's size and maintenance modes
 * @param symmetric - Treat the tables as interchangeable, which keeps one state of each orbit
 * @returns The specification to check
 */
export function deploySpecification(config: DeployMachineConfig, symmetric = false) {
  const machine = buildDeployMachine(config);
  const slot = config.slot ?? "enum";
  const inScript = (state: any, i: number) => state.step.$eq("Script").$and(state.idx.$eq(i));
  const forEachScript = (state: any, body: (i: number, table: string) => any) =>
    all(
      Array.from({ length: config.maxMigrations }, (_, k) => k + 1).flatMap((i) =>
        config.tables.map((table) => implies(inScript(state, i), body(i, table))),
      ),
    );
  const symmetry = symmetric
    ? [
        {
          names: [...config.tables],
          keys: [
            "tables",
            "records",
            ...Array.from({ length: config.maxMigrations + 1 }, (_, i) => `h${i}`),
          ],
        },
      ]
    : undefined;
  return specifyMachine(machine as any, {
    ...(symmetry ? { symmetry } : {}),
    invariants: [
      invariant<any>("scriptReadsPreviousRecords", (state) =>
        forEachScript(state, (i, table) => {
          const before = decodeHistory(state[`h${i - 1}`][table], slot);
          const shown = state.tables[table];
          return implies(
            before.here,
            all([
              shown.here.$eq(true),
              keepsFields(readShape(shown), before),
              keepsRecords(readShape(shown), before),
            ]),
          );
        }),
      ),
      invariant<any>("scriptWritesTargetRecords", (state) =>
        forEachScript(state, (i, table) => {
          const target = decodeHistory(state[`h${i}`][table], slot);
          const shown = state.tables[table];
          return implies(
            target.here,
            all([shown.here.$eq(true), takesValues(readShape(shown), target)]),
          );
        }),
      ),
      invariant<any>("freshWorkspaceStartsEmpty", (state) =>
        implies(
          state.fresh.$eq(true).$and(state.step.$eq("Start")),
          all(
            config.tables.map((table) =>
              state.tables[table].here.$eq(false).$and(state.records[table].rec.$eq(false)),
            ),
          ),
        ),
      ),
      invariant<any>("tablesKeepRecords", (state) =>
        all(
          config.tables.map((table) =>
            implies(
              state.records[table].rec.$eq(true),
              keepsRecords(readShape(state.tables[table]), readShape(state.records[table])),
            ),
          ),
        ),
      ),
    ],
  });
}
