import * as c from "@toiroakr/chisel";
import { internalError } from "#/cli/errors/errors";
import type { WorkspaceExpiryRead } from "#/cli/workspace/expiry";

const ExpiryRead = c.variants("state", {
  readFailed: c.object({}),
  unset: c.object({}),
  invalid: c.object({ value: c.rawString() }),
  pending: c.object({ expiresAt: c.jsDate() }),
  expired: c.object({ expiresAt: c.jsDate() }),
});

const Verdict = c.variants("verdict", {
  candidate: c.object({}),
  keep: c.object({}),
});

export const decideExpiryDeletion = c.behavior("decide-expiry-deletion", {
  input: ExpiryRead,
  result: Verdict,
  effects: c.variants("type", { none: c.object({}) }),
  ensures: (clause) => [
    clause.always("only an expired expiry yields a candidate", (read, answer) =>
      c.or(c.eq(read.state, "expired"), c.eq(answer.verdict, "keep")),
    ),
  ],
});

export const decideExpiryDeletionImplementation = c.implement(decideExpiryDeletion, {
  cases: {
    readFailed: c.model("keep-after-failed-read", () => ({
      result: { verdict: "keep" },
      effects: [],
    })),
    unset: c.model("keep-unset", () => ({ result: { verdict: "keep" }, effects: [] })),
    invalid: c.model("keep-invalid", () => ({ result: { verdict: "keep" }, effects: [] })),
    pending: c.model("keep-pending", () => ({ result: { verdict: "keep" }, effects: [] })),
    expired: c.model("candidate-expired", () => ({
      result: { verdict: "candidate" },
      effects: [],
    })),
  },
  controls: {},
});

/**
 * Whether a workspace's expiry read makes it a candidate for `prune --expired`.
 *
 * Only an expiry that has passed does. A failed read, a missing expiry, a value this CLI
 * could not have written, and an expiry still in the future all keep the workspace.
 * @param read - What reading the workspace's expiry produced
 * @returns True when the workspace may be deleted
 */
export function isPruneCandidate(read: WorkspaceExpiryRead): boolean {
  const input = "error" in read ? ({ state: "readFailed" } as const) : read.expiry;
  try {
    return c.performSync(decideExpiryDeletionImplementation, input).result.verdict === "candidate";
  } catch (error) {
    throw internalError(
      `The prune decision model rejected the expiry read: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}
