import * as c from "@toiroakr/chisel/full";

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
      read.state.$eq("expired").$or(answer.verdict.$eq("keep")),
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
