import * as c from "@toiroakr/chisel";
// c.implies and c.iff are typed boolean | Rule until chisel 0.7.1, which clause.always rejects
import { internalError } from "#/cli/errors/errors";
import type { Rule } from "@toiroakr/chisel";

const Failure = c.variants("type", {
  preFailed: c.object({
    rollsBackOnFailure: c.boolean(),
    inProgress: c.boolean(),
    outcomeUnknown: c.boolean(),
    partiallyApplied: c.boolean(),
    runEnded: c.boolean(),
  }),
});

const Outcome = c.variants("kind", {
  keepSchema: c.object({}),
  rollback: c.object({ recordMayExist: c.boolean() }),
});

export type PreFailureFacts = Omit<Extract<c.Infer<typeof Failure>, { type: "preFailed" }>, "type">;
export type PreFailureOutcome = c.Infer<typeof Outcome>;

export type PreFailureActions = {
  keepSchema: () => void | Promise<void>;
  rollback: (input: { recordMayExist: boolean }) => void | Promise<void>;
};

const decidePreFailure = c.behavior("decide-pre-failure", {
  input: Failure,
  result: Outcome,
  effects: c.variants("type", { none: c.object({}) }),
  ensures: (clause) => [
    clause.always(
      "an unknown outcome keeps the schema",
      (facts, answer) =>
        c.implies(c.eq(facts.outcomeUnknown, true), c.eq(answer.kind, "keepSchema")) as Rule,
    ),
    clause.always(
      "a rollback clears the record only when none may exist",
      (facts, answer) =>
        c.implies(
          c.eq(answer.kind, "rollback"),
          c.iff(
            c.eq(answer.recordMayExist, true),
            c.or(c.eq(facts.inProgress, true), c.eq(facts.partiallyApplied, true)),
          ),
        ) as Rule,
    ),
  ],
});

export const decidePreFailureImplementation = c.implement(decidePreFailure, {
  cases: {
    preFailed: c.model("keep-or-roll-back", (facts) => {
      const is = (value: Parameters<typeof c.eq>[0]) => c.eq(value, true);
      const recordMayExist = c.or(is(facts.inProgress), is(facts.partiallyApplied));
      const rollbackIsSafe = c.or(
        is(facts.runEnded),
        c.and(c.not(is(facts.inProgress)), c.not(is(facts.partiallyApplied))),
      );
      const rollsBack = is(facts.rollsBackOnFailure);
      const keepsSchema = c.or(
        is(facts.outcomeUnknown),
        c.and(rollsBack, c.not(rollbackIsSafe)),
        c.and(c.not(rollsBack), recordMayExist),
      );
      return {
        result: c.choose(
          keepsSchema,
          { kind: "keepSchema" as const },
          { kind: "rollback" as const, recordMayExist: c.choose(recordMayExist, true, false) },
        ),
        effects: [],
      };
    }),
  },
  controls: {},
});

/**
 * Decide what a failed Pre-phase or script leaves behind, and carry the decision out.
 * @param facts - What the failure and the migration say
 * @param actions - The writes the decision may order
 * @returns A promise that settles once the ordered write has run
 */
export async function settlePreFailure(
  facts: PreFailureFacts,
  actions: PreFailureActions,
): Promise<void> {
  let outcome: PreFailureOutcome;
  try {
    outcome = c.performSync(decidePreFailureImplementation, { type: "preFailed", ...facts }).result;
  } catch (error) {
    throw internalError(
      `The Pre-phase failure model rejected the facts: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (outcome.kind === "keepSchema") await actions.keepSchema();
  else await actions.rollback({ recordMayExist: outcome.recordMayExist });
}
