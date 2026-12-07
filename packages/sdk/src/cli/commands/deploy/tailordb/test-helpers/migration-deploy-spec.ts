import { invariant, specifyMachine } from "@toiroakr/chisel/verification";
import {
  and,
  asNode,
  at,
  buildDeployMachine,
  decodeSlot,
  type DeployMachineConfig,
  iff,
  implies,
  ite,
  keepsFields,
  keepsRecords,
  makeRelax,
  not,
  platformAcceptsRestore,
  or,
  scriptSlot,
  SHAPE_KEYS,
  type Shape,
  type StateNode,
  takesValues,
  type Truth,
} from "./migration-deploy-machine";

const readShape = (state: StateNode) =>
  Object.fromEntries(SHAPE_KEYS.map((key) => [key, at(state, key).$eq(true)])) as Shape;
const all = (values: readonly Truth[]) => and(...values);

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
  const inScript = (state: StateNode, i: number) =>
    and(at(state, "step").$eq("Script"), at(state, "idx").$eq(i));
  const forEachScript = (state: StateNode, body: (i: number, table: string) => Truth) =>
    all(
      Array.from({ length: config.maxMigrations }, (_, k) => k + 1).flatMap((i) =>
        config.tables.map((table) => implies(inScript(state, i), body(i, table))),
      ),
    );
  const forEachRolledBack = (state: StateNode, body: (i: number, table: string) => Truth) =>
    all(
      Array.from({ length: config.maxMigrations }, (_, k) => k + 1).flatMap((i) =>
        config.tables.map((table) =>
          implies(
            and(at(state, "step").$eq("RolledBack"), at(state, "idx").$eq(i)),
            body(i, table),
          ),
        ),
      ),
    );
  const symmetry = symmetric
    ? [
        {
          names: [...config.tables],
          ...(config.emptyRecords ? { commands: ["table"] } : {}),
          keys: [
            "tables",
            "records",
            ...(config.emptyRecords ? ["prev"] : []),
            ...Array.from({ length: config.maxMigrations + 1 }, (_, i) => `h${i}`),
          ],
        },
      ]
    : undefined;
  return specifyMachine(machine, {
    ...(symmetry ? { symmetry } : {}),
    invariants: [
      invariant<unknown>("scriptReadsPreviousRecords", (term) => {
        const state = asNode(term);
        return forEachScript(state, (i, table) => {
          const before = decodeSlot(at(state, `h${i - 1}`, table), slot);
          const shown = at(state, "tables", table);
          return implies(
            before.here,
            all([
              at(shown, "here").$eq(true),
              keepsFields(readShape(shown), before),
              keepsRecords(readShape(shown), before),
            ]),
          );
        });
      }),
      invariant<unknown>("scriptWritesTargetRecords", (term) => {
        const state = asNode(term);
        return forEachScript(state, (i, table) => {
          const target = decodeSlot(at(state, `h${i}`, table), slot);
          const shown = at(state, "tables", table);
          return implies(
            target.here,
            all([at(shown, "here").$eq(true), takesValues(readShape(shown), target)]),
          );
        });
      }),
      invariant<unknown>("freshWorkspaceStartsEmpty", (term) => {
        const state = asNode(term);
        return implies(
          and(at(state, "fresh").$eq(true), at(state, "step").$eq("Start")),
          all(
            config.tables.map((table) =>
              and(
                at(state, "tables", table, "here").$eq(false),
                at(state, "records", table, "rec").$eq(false),
              ),
            ),
          ),
        );
      }),
      ...(config.emptyRecords
        ? [
            invariant<unknown>("recordsVanishOnlyWithAScriptOrARecreate", (term) => {
              const state = asNode(term);
              return all(
                Array.from({ length: config.maxMigrations }, (_, k) => k + 1).flatMap((i) =>
                  config.tables.map((table) => {
                    const before = decodeSlot(at(state, `h${i - 1}`, table), slot);
                    const after = decodeSlot(at(state, `h${i}`, table), slot);
                    return implies(
                      all([
                        at(state, "idx").$eq(i),
                        at(state, "prev", table).$eq(true),
                        at(state, "records", table, "rec").$eq(false),
                        at(state, "prevStep").$ne("Script"),
                        at(state, "tables", table, "here").$eq(true),
                      ]),
                      or(not(before.here), not(after.here)),
                    );
                  }),
                ),
              );
            }),
          ]
        : []),
      ...(config.failure
        ? [
            invariant<unknown>("rollbackRestoresWhatTheRecordsAllow", (term) => {
              const state = asNode(term);
              return forEachRolledBack(state, (i, table) => {
                const before = decodeSlot(at(state, `h${i - 1}`, table), slot);
                const shown = at(state, "tables", table);
                const records = at(state, "records", table);
                return implies(
                  or(
                    not(at(records, "rec").$eq(true)),
                    not(before.here),
                    platformAcceptsRestore(before, readShape(records)),
                  ),
                  all([
                    iff(at(shown, "here").$eq(true), before.here),
                    ...SHAPE_KEYS.map((key) => iff(readShape(shown)[key], before[key])),
                  ]),
                );
              });
            }),
            invariant<unknown>("rollbackDropsTheRecordsOfADroppedTable", (term) => {
              const state = asNode(term);
              return forEachRolledBack(state, (_i, table) =>
                implies(
                  at(state, "tables", table, "here").$eq(false),
                  at(state, "records", table, "rec").$eq(false),
                ),
              );
            }),
            invariant<unknown>("rollbackLeavesATableOnlyWhereRecordsConflict", (term) => {
              const state = asNode(term);
              const relax = makeRelax(config.mutation);
              return forEachRolledBack(state, (i, table) => {
                const before = decodeSlot(at(state, `h${i - 1}`, table), slot);
                const after = decodeSlot(at(state, `h${i}`, table), slot);
                const shown = at(state, "tables", table);
                const records = at(state, "records", table);
                const left = scriptSlot(relax, before, after);
                return implies(
                  and(
                    at(records, "rec").$eq(true),
                    before.here,
                    not(platformAcceptsRestore(before, readShape(records))),
                  ),
                  all([
                    iff(at(shown, "here").$eq(true), left.here),
                    ...SHAPE_KEYS.map((key) => iff(readShape(shown)[key], left[key])),
                  ]),
                );
              });
            }),
            ...(config.emptyRecords
              ? [
                  invariant<unknown>("rollbackKeepsRecordsOfKeptTables", (term) => {
                    const state = asNode(term);
                    return all(
                      Array.from({ length: config.maxMigrations }, (_, k) => k + 1).flatMap((i) =>
                        config.tables.map((table) => {
                          const before = decodeSlot(at(state, `h${i - 1}`, table), slot);
                          return implies(
                            all([
                              at(state, "step").$eq("RolledBack"),
                              at(state, "idx").$eq(i),
                              before.here,
                              at(state, "prev", table).$eq(true),
                            ]),
                            at(state, "records", table, "rec").$eq(true),
                          );
                        }),
                      ),
                    );
                  }),
                ]
              : []),
          ]
        : []),
      invariant<unknown>("tablesKeepRecords", (term) => {
        const state = asNode(term);
        const rolledBack = at(state, "step").$eq("RolledBack");
        return all(
          config.tables.map((table) => {
            const shown = readShape(at(state, "tables", table));
            const held = readShape(at(state, "records", table));
            // The Platform accepts a shape that drops an enum value the records hold, so a rollback can leave them unreadable.
            const rejects = config.failure && !config.strictRollback;
            return implies(
              at(state, "records", table, "rec").$eq(true),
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
