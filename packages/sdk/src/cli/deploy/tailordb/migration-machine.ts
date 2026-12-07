import * as c from "@toiroakr/chisel/runtime";

const State = c.object({ settled: c.enum(["pending", "kept", "rolledBack"] as const) });

const Command = c.variants("type", {
  preFailed: c.object({
    rollsBackOnFailure: c.boolean(),
    inProgress: c.boolean(),
    outcomeUnknown: c.boolean(),
    partiallyApplied: c.boolean(),
    runEnded: c.boolean(),
  }),
  keepSchema: c.object({}),
  rollback: c.object({ recordMayExist: c.boolean() }),
});

type FailureState = c.Infer<typeof State>;
type FailureCommand = c.Infer<typeof Command>;
type MachineResult =
  | { state: FailureState; commands?: readonly FailureCommand[] }
  | { effects: readonly c.Effect<FailureState>[]; commands?: readonly FailureCommand[] };

export type PreFailureFacts =
  Extract<FailureCommand, { type: "preFailed" }> extends infer Facts
    ? { [Key in Exclude<keyof Facts, "type">]: Facts[Key] }
    : never;

export type PreFailureOutcome =
  | { kind: "keepSchema" }
  | { kind: "rollback"; recordMayExist: boolean };

export type PreFailureActions = {
  keepSchema: () => void | Promise<void>;
  rollback: (input: { recordMayExist: boolean }) => void | Promise<void>;
};

export const migrationFailureMachine = c.machine<FailureState, FailureCommand>(
  "migration failure",
  {
    state: State,
    command: Command,
    initial: [{ settled: "pending" }],
    update: (state, command) =>
      c.matchValue<typeof Command, MachineResult>(Command, command, {
        preFailed: (facts) => {
          const recordMayExist = facts.inProgress.$eq(true).$or(facts.partiallyApplied.$eq(true));
          const rollbackIsSafe = facts.runEnded
            .$eq(true)
            .$or(facts.inProgress.$eq(false).$and(facts.partiallyApplied.$eq(false)));
          const rollsBack = facts.rollsBackOnFailure.$eq(true);
          const keepsSchema = facts.outcomeUnknown
            .$eq(true)
            .$or(rollsBack.$and(rollbackIsSafe.$not()))
            .$or(rollsBack.$not().$and(recordMayExist));
          return {
            state,
            commands: c.choose<readonly FailureCommand[]>(
              keepsSchema,
              [{ type: "keepSchema" as const }],
              [
                {
                  type: "rollback" as const,
                  recordMayExist: c.choose<boolean>(recordMayExist, true, false),
                },
              ],
            ),
          };
        },
        keepSchema: () => ({
          effects: [c.effect("keepPreMigrationSchema", { settled: "kept" as const })],
        }),
        rollback: () => ({
          effects: [c.effect("rollbackMigration", { settled: "rolledBack" as const })],
        }),
      }),
  },
);

/**
 * Decide what a failed Pre-phase or script leaves behind, and carry the decision out.
 * @param facts - What the failure and the migration say
 * @param actions - The writes the machine may order
 * @returns A promise that settles once the ordered write has run
 */
export async function settlePreFailure(
  facts: PreFailureFacts,
  actions: PreFailureActions,
): Promise<void> {
  const run = await c.driveMachine(
    migrationFailureMachine,
    { settled: "pending" },
    { type: "preFailed", ...facts },
    {
      perform: async (effect) => {
        if (effect.name === "keepPreMigrationSchema") await actions.keepSchema();
        else await actions.rollback({ recordMayExist: recordMayExistOf(effect.command) });
      },
    },
  );
  const [failure] = run.failures;
  if (failure) throw failure.error;
}

function recordMayExistOf(command: FailureCommand): boolean {
  return command.type === "rollback" && command.recordMayExist;
}
