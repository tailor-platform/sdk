// oxlint-disable typescript/no-non-null-assertion -- Every table name read comes from `config.tables`.
import { invariant, specifyMachine } from "@toiroakr/chisel/verification";
import {
  and,
  at,
  buildDeployMachine,
  decodeSlot,
  type DeployMachineConfig,
  implies,
  keepsFields,
  keepsRecords,
  readShape,
  takesValues,
  type Truth,
} from "./migration-deploy-machine";
import type * as c from "@toiroakr/chisel/runtime";

interface ShapeFlags {
  fp: boolean;
  fr: boolean;
  fu: boolean;
  ex: boolean;
  ey: boolean;
}
interface SpecState {
  step: string;
  idx: number;
  fresh: boolean;
  tables: Record<string, ShapeFlags & { here: boolean }>;
  records: Record<string, ShapeFlags & { rec: boolean }>;
  history: Record<string, unknown>[];
}

/**
 * What the deploy flow must keep at each step, from the user docs: a migration script reads the
 * records of the schema before the migration and writes the values of the schema after it, and no
 * step gives a table a shape its records violate.
 * @param config - The machine's size and maintenance modes
 * @returns The specification to check
 */
export function deploySpecification(config: DeployMachineConfig) {
  const machine = buildDeployMachine(config);
  const slot = config.slot ?? "enum";
  const inScript = (state: c.TermOf<SpecState>, i: number) =>
    and(state.step.$eq("Script"), state.idx.$eq(i));
  const forEachScript = (state: c.TermOf<SpecState>, body: (i: number, table: string) => Truth) =>
    and(
      ...Array.from({ length: config.maxMigrations }, (_, k) => k + 1).flatMap((i) =>
        config.tables.map((table) => implies(inScript(state, i), body(i, table))),
      ),
    );
  return specifyMachine(machine, {
    invariants: [
      invariant<SpecState>("scriptReadsPreviousRecords", (state) =>
        forEachScript(state, (i, table) => {
          const before = decodeSlot(at(state.history.$at(i - 1), table), slot);
          const shown = state.tables[table]!;
          return implies(
            before.here,
            and(
              shown.here.$eq(true),
              keepsFields(readShape(shown), before),
              keepsRecords(readShape(shown), before),
            ),
          );
        }),
      ),
      invariant<SpecState>("scriptWritesTargetRecords", (state) =>
        forEachScript(state, (i, table) => {
          const target = decodeSlot(at(state.history.$at(i), table), slot);
          const shown = state.tables[table]!;
          return implies(
            target.here,
            and(shown.here.$eq(true), takesValues(readShape(shown), target)),
          );
        }),
      ),
      invariant<SpecState>("freshWorkspaceStartsEmpty", (state) =>
        implies(
          and(state.fresh.$eq(true), state.step.$eq("Start")),
          and(
            ...config.tables.map((table) =>
              and(state.tables[table]!.here.$eq(false), state.records[table]!.rec.$eq(false)),
            ),
          ),
        ),
      ),
      invariant<SpecState>("tablesKeepRecords", (state) =>
        and(
          ...config.tables.map((table) =>
            implies(
              state.records[table]!.rec.$eq(true),
              keepsRecords(readShape(state.tables[table]!), readShape(state.records[table]!)),
            ),
          ),
        ),
      ),
    ],
  });
}
