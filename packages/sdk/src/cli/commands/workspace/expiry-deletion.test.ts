import * as c from "@toiroakr/chisel/full";
import { describe, expect, test } from "vitest";
import { readWorkspaceExpiry, type WorkspaceExpiryRead } from "#/cli/workspace/expiry";
import {
  decideExpiryDeletion,
  decideExpiryDeletionImplementation,
  isPruneCandidate,
} from "./expiry-deletion";

const NOW = new Date("2026-09-07T12:00:00Z");

const reads: [string, WorkspaceExpiryRead, boolean][] = [
  ["a failed read", { error: new Error("permission denied") }, false],
  ["no recorded expiry", { expiry: readWorkspaceExpiry(undefined, NOW) }, false],
  [
    "a value this CLI could not have written",
    { expiry: readWorkspaceExpiry({ "sdk-expires-at": "yesterday" }, NOW) },
    false,
  ],
  [
    "an expiry in the future",
    { expiry: readWorkspaceExpiry({ "sdk-expires-at": "s-1788782401" }, NOW) },
    false,
  ],
  [
    "an expiry that has passed",
    { expiry: readWorkspaceExpiry({ "sdk-expires-at": "s-1788782399" }, NOW) },
    true,
  ],
];

describe("isPruneCandidate", () => {
  test.for(reads)("for %s answers %s", ([, read, expected]) => {
    expect(isPruneCandidate(read)).toBe(expected);
  });

  test("names the prune decision when the expiry read does not fit the model", () => {
    const malformed = { expiry: { state: "expired" } } as unknown as WorkspaceExpiryRead;

    expect(() => isPruneCandidate(malformed)).toThrow(
      /prune decision.*\$\.expiresAt: Expected a valid Date/s,
    );
  });
});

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
