import * as c from "@toiroakr/chisel/full";
import { expect, test } from "vitest";
import {
  decideExpiryDeletion,
  decideExpiryDeletionImplementation,
} from "./test-helpers/expiry-deletion.chisel";

test("only an expired expiry can make a workspace a deletion candidate", () => {
  const report = c.verify(decideExpiryDeletionImplementation);

  expect(report.status).toBe("verified");
});

test("the invariant refutes a model that deletes after a failed read", () => {
  const deletesAfterFailedRead = c.implement(decideExpiryDeletion, {
    cases: {
      readFailed: c.model("candidate-after-failed-read", () => ({
        result: { verdict: "candidate" },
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

  const report = c.verify(deletesAfterFailedRead);

  expect(report.status).toBe("refuted");
});
