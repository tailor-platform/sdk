import * as c from "@toiroakr/chisel";
import { internalError } from "#/cli/errors/errors";
import type { WorkspaceExpiryRead } from "#/cli/workspace/expiry";

const ExpiryRead = c.variants("state", {
  readFailed: c.describe(c.object({}), "the workspace's labels could not be read"),
  unset: c.describe(c.object({}), "the workspace carries no expiry label"),
  invalid: c.describe(
    c.object({ value: c.rawString() }),
    "the expiry label holds a value this CLI could not have written",
  ),
  recorded: c.describe(
    c.object({ expiresAt: c.jsDate(), now: c.jsDate() }),
    "the expiry label holds a valid expiry time",
  ),
});

const Verdict = c.variants("verdict", {
  candidate: c.describe(c.object({}), "the workspace is offered for deletion"),
  keep: c.describe(
    c.object({ reason: c.enum(["readFailed", "unset", "invalid", "notExpired"]) }),
    "the workspace is left alone",
  ),
});

export const decideExpiryDeletion = c.behavior("decide-expiry-deletion", {
  input: ExpiryRead,
  result: Verdict,
  effects: c.variants("type", { none: c.object({}) }),
  ensures: (clause) => [
    clause.always("only an expiry that has passed yields a candidate", (read, answer) =>
      c.or(
        c.eq(answer.verdict, "keep"),
        c.and(c.eq(read.state, "recorded"), c.lte(read.expiresAt, read.now)),
      ),
    ),
    clause.always("an expiry that has passed always yields a candidate", (read, answer) =>
      c.or(
        c.eq(answer.verdict, "candidate"),
        c.not(c.and(c.eq(read.state, "recorded"), c.lte(read.expiresAt, read.now))),
      ),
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
