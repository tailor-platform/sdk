// oxlint-disable typescript/no-non-null-assertion -- Every table name read comes from `config.tables`.
import { invariant, specifyMachine } from "@toiroakr/chisel/verification";
import {
  and,
  at,
  buildDeployMachine,
  decodeSlot,
  type DeployMachineConfig,
  iff,
  implies,
  ite,
  keepsFields,
  keepsRecords,
  mapShape,
  not,
  or,
  platformAcceptsRestore,
  readShape,
  relaxedShape,
  scriptSlot,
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
  prev: Record<string, boolean>;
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
  const forEachIn =
    (step: string) => (state: c.TermOf<SpecState>, body: (i: number, table: string) => Truth) =>
      and(
        ...Array.from({ length: config.maxMigrations }, (_, k) => k + 1).flatMap((i) =>
          config.tables.map((table) =>
            implies(and(state.step.$eq(step), state.idx.$eq(i)), body(i, table)),
          ),
        ),
      );
  const forEachScript = forEachIn("Script");
  const forEachRolledBack = forEachIn("RolledBack");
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
      ...(config.failure
        ? [
            invariant<SpecState>("rollbackRestoresWhatTheRecordsAllow", (state) =>
              forEachRolledBack(state, (i, table) => {
                const before = decodeSlot(at(state.history.$at(i - 1), table), slot);
                const shown = state.tables[table]!;
                const records = state.records[table]!;
                return implies(
                  or(
                    not(records.rec.$eq(true)),
                    not(before.here),
                    platformAcceptsRestore(before, readShape(records)),
                  ),
                  and(
                    iff(shown.here.$eq(true), before.here),
                    ...Object.values(mapShape((key) => iff(readShape(shown)[key], before[key]))),
                  ),
                );
              }),
            ),
            invariant<SpecState>("rollbackDropsTheRecordsOfADroppedTable", (state) =>
              forEachRolledBack(state, (_i, table) =>
                implies(state.tables[table]!.here.$eq(false), state.records[table]!.rec.$eq(false)),
              ),
            ),
            invariant<SpecState>("rollbackLeavesATableOnlyWhereRecordsConflict", (state) =>
              forEachRolledBack(state, (i, table) => {
                const before = decodeSlot(at(state.history.$at(i - 1), table), slot);
                const after = decodeSlot(at(state.history.$at(i), table), slot);
                const shown = state.tables[table]!;
                const records = state.records[table]!;
                const left = scriptSlot(relaxedShape, before, after);
                return implies(
                  and(
                    records.rec.$eq(true),
                    before.here,
                    not(platformAcceptsRestore(before, readShape(records))),
                  ),
                  and(
                    iff(shown.here.$eq(true), left.here),
                    ...Object.values(mapShape((key) => iff(readShape(shown)[key], left[key]))),
                  ),
                );
              }),
            ),
            invariant<SpecState>("rollbackKeepsRecordsOfKeptTables", (state) =>
              forEachRolledBack(state, (i, table) =>
                implies(
                  and(
                    decodeSlot(at(state.history.$at(i - 1), table), slot).here,
                    state.prev[table]!.$eq(true),
                  ),
                  state.records[table]!.rec.$eq(true),
                ),
              ),
            ),
          ]
        : []),
      invariant<SpecState>("tablesKeepRecords", (state) => {
        const rolledBack = state.step.$eq("RolledBack");
        return and(
          ...config.tables.map((table) => {
            const shown = readShape(state.tables[table]!);
            const held = readShape(state.records[table]!);
            const rejects = config.failure && !config.strictRollback;
            return implies(
              state.records[table]!.rec.$eq(true),
              rejects
                ? ite(rolledBack, platformAcceptsRestore(shown, held), keepsRecords(shown, held))
                : keepsRecords(shown, held),
            );
          }),
        );
      }),
    ],
  });
}
