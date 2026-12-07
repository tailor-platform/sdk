import { checkMachine, specifyMachine } from "@toiroakr/chisel/verification";
import { describe, expect, test } from "vitest";
import {
  migrationFailureMachine,
  type PreFailureFacts,
  type PreFailureOutcome,
  settlePreFailure,
} from "./migration-machine";

const FLAGS = [
  "rollsBackOnFailure",
  "inProgress",
  "outcomeUnknown",
  "partiallyApplied",
  "runEnded",
] as const;

function allFacts(): PreFailureFacts[] {
  return Array.from({ length: 1 << FLAGS.length }, (_, bits) => {
    const facts = Object.fromEntries(
      FLAGS.map((flag, index) => [flag, ((bits >> index) & 1) === 1]),
    );
    return facts as PreFailureFacts;
  });
}

function referenceOutcome(facts: PreFailureFacts): PreFailureOutcome {
  const rollbackIsSafe = facts.runEnded || (!facts.inProgress && !facts.partiallyApplied);
  const keeps =
    facts.outcomeUnknown ||
    (facts.rollsBackOnFailure ? !rollbackIsSafe : facts.inProgress || facts.partiallyApplied);
  if (keeps) return { kind: "keepSchema" };
  return { kind: "rollback", recordMayExist: facts.inProgress || facts.partiallyApplied };
}

async function outcomeOf(facts: PreFailureFacts): Promise<PreFailureOutcome[]> {
  const outcomes: PreFailureOutcome[] = [];
  await settlePreFailure(facts, {
    keepSchema: () => {
      outcomes.push({ kind: "keepSchema" });
    },
    rollback: ({ recordMayExist }) => {
      outcomes.push({ kind: "rollback", recordMayExist });
    },
  });
  return outcomes;
}

describe("settlePreFailure", () => {
  test("decides what a failed Pre-phase or script leaves, as the deploy did inline", async () => {
    const decided = await Promise.all(
      allFacts().map(async (facts) => ({ facts, outcomes: await outcomeOf(facts) })),
    );
    expect(decided).toEqual(
      allFacts().map((facts) => ({ facts, outcomes: [referenceOutcome(facts)] })),
    );
  });

  test("a failure whose outcome is unknown keeps the schema", async () => {
    const outcomes = await outcomeOf({
      rollsBackOnFailure: false,
      inProgress: false,
      outcomeUnknown: true,
      partiallyApplied: false,
      runEnded: true,
    });
    expect(outcomes).toEqual([{ kind: "keepSchema" }]);
  });

  test("rethrows what a rollback or a kept schema raises", async () => {
    const facts = allFacts()[0] as PreFailureFacts;
    await expect(
      settlePreFailure(facts, {
        keepSchema: () => {
          throw new Error("write failed");
        },
        rollback: () => {
          throw new Error("write failed");
        },
      }),
    ).rejects.toThrow("write failed");
  });
});

describe("migrationFailureMachine", () => {
  test("holds on every combination of facts", () => {
    const report = checkMachine(specifyMachine(migrationFailureMachine, {}));
    expect(report.status).toBe("held");
  });
});
