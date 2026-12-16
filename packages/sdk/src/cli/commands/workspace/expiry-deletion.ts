import * as c from "@toiroakr/chisel";
import { internalError } from "#/cli/errors/errors";
import type { WorkspaceExpiryRead } from "#/cli/workspace/expiry";
import type { Rule } from "@toiroakr/chisel";

const ExpiryRead = c.variants("state", {
  readFailed: c.object({}),
  unset: c.object({}),
  invalid: c.object({ value: c.rawString() }),
  recorded: c.object({ expiresAt: c.jsDate(), now: c.jsDate() }),
});

const Verdict = c.variants("verdict", {
  candidate: c.object({}),
  keep: c.object({ reason: c.enum(["readFailed", "unset", "invalid", "notExpired"]) }),
});

const decideExpiryDeletion = c.behavior("decide-expiry-deletion", {
  input: ExpiryRead,
  result: Verdict,
  effects: c.variants("type", { none: c.object({}) }),
  ensures: (clause) => [
    clause.always(
      "a candidate exactly when the expiry has passed",
      (read, answer) =>
        // c.iff is typed boolean | Rule even when both sides are rules, which always() rejects
        c.iff(
          c.eq(answer.verdict, "candidate"),
          c.and(c.eq(read.state, "recorded"), c.lte(read.expiresAt, read.now)),
        ) as Rule,
    ),
  ],
});

export const decideExpiryDeletionImplementation = c.implement(decideExpiryDeletion, {
  cases: {
    readFailed: c.model("keep-after-failed-read", () => ({
      result: { verdict: "keep", reason: "readFailed" },
      effects: [],
    })),
    unset: c.model("keep-unset", () => ({
      result: { verdict: "keep", reason: "unset" },
      effects: [],
    })),
    invalid: c.model("keep-invalid", () => ({
      result: { verdict: "keep", reason: "invalid" },
      effects: [],
    })),
    recorded: c.model("compare-expiry", (read) => ({
      result: c.choose(
        c.lte(read.expiresAt, read.now),
        { verdict: "candidate" as const },
        { verdict: "keep" as const, reason: "notExpired" as const },
      ),
      effects: [],
    })),
  },
  controls: {},
});

/** Whether a workspace becomes a deletion candidate, and if not, why it is kept. */
export type PruneVerdict =
  | { verdict: "candidate" }
  | { verdict: "keep"; reason: "readFailed" | "unset" | "invalid" | "notExpired" };

/**
 * Decide whether a workspace's expiry read makes it a candidate for `prune --expired`.
 *
 * Only a recorded expiry at or before the reference time does. A failed read, a missing
 * expiry, a value this CLI could not have written, and an expiry still in the future all
 * keep the workspace.
 * @param read - What reading the workspace's expiry produced
 * @param now - Reference time
 * @returns The verdict, with the reason when the workspace is kept
 */
export function decidePruneVerdict(read: WorkspaceExpiryRead, now: Date): PruneVerdict {
  const input =
    "error" in read
      ? ({ state: "readFailed" } as const)
      : read.expiry.state === "recorded"
        ? ({ state: "recorded", expiresAt: read.expiry.expiresAt, now } as const)
        : read.expiry;
  try {
    return c.performSync(decideExpiryDeletionImplementation, input).result;
  } catch (error) {
    throw internalError(
      `The prune decision model rejected the expiry read: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}
