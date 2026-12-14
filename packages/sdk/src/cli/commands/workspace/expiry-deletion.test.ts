import * as c from "@toiroakr/chisel";
import { verify } from "@toiroakr/chisel/full";
import { describe, expect, test } from "vitest";
import { type WorkspaceExpiryRead } from "#/cli/workspace/expiry";
import {
  decideExpiryDeletion,
  decideExpiryDeletionImplementation,
  decidePruneVerdict,
} from "./expiry-deletion";

const NOW = new Date("2026-09-07T12:00:00Z");

const secondsFromNow = (seconds: number): WorkspaceExpiryRead => ({
  expiry: { state: "recorded", expiresAt: new Date(NOW.getTime() + seconds * 1000) },
});

describe("decidePruneVerdict", () => {
  test.for([
    ["a failed read", { error: new Error("permission denied") }, "readFailed"],
    ["no recorded expiry", { expiry: { state: "unset" } }, "unset"],
    [
      "a value this CLI could not have written",
      { expiry: { state: "invalid", value: "yesterday" } },
      "invalid",
    ],
    ["an expiry one second in the future", secondsFromNow(1), "notExpired"],
  ] as const)("keeps the workspace for %s, with the reason %s", ([, read, reason]) => {
    expect(decidePruneVerdict(read, NOW)).toEqual({
      verdict: "keep",
      reason,
    });
  });

  test.for([
    ["an expiry one second in the past", secondsFromNow(-1)],
    ["an expiry exactly at the reference time", secondsFromNow(0)],
  ] as const)("makes the workspace a candidate for %s", ([, read]) => {
    expect(decidePruneVerdict(read, NOW)).toEqual({ verdict: "candidate" });
  });

  test("names the prune decision when the expiry read does not fit the model", () => {
    const malformed = { expiry: { state: "invalid" } } as unknown as WorkspaceExpiryRead;

    expect(() => decidePruneVerdict(malformed, NOW)).toThrow(/prune decision.*\$\.value: /s);
  });
});

describe("the expiry deletion invariant", () => {
  test("holds for the model prune runs", () => {
    expect(verify(decideExpiryDeletionImplementation).status).toBe("verified");
  });

  test("refutes a model that deletes after a failed read", () => {
    const model = c.implement(decideExpiryDeletion, {
      cases: {
        readFailed: c.model("candidate-after-failed-read", () => ({
          result: { verdict: "candidate" },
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
        recorded: c.model("compare", (read) => ({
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

    expect(verify(model).status).toBe("refuted");
  });

  test("refutes a model whose comparison is off by one at the reference time", () => {
    const model = c.implement(decideExpiryDeletion, {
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
        recorded: c.model("compare", (read) => ({
          result: c.choose(
            c.lt(read.expiresAt, read.now),
            { verdict: "candidate" as const },
            { verdict: "keep" as const, reason: "notExpired" as const },
          ),
          effects: [],
        })),
      },
      controls: {},
    });

    expect(verify(model).status).toBe("refuted");
  });

  test("refutes a model that never deletes a workspace whose expiry has passed", () => {
    const model = c.implement(decideExpiryDeletion, {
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
        recorded: c.model("never-candidate", () => ({
          result: { verdict: "keep", reason: "notExpired" },
          effects: [],
        })),
      },
      controls: {},
    });

    expect(verify(model).status).toBe("refuted");
  });

  test("does not verify a model whose comparison is inverted", () => {
    const model = c.implement(decideExpiryDeletion, {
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
        recorded: c.model("compare", (read) => ({
          result: c.choose(
            c.gte(read.expiresAt, read.now),
            { verdict: "candidate" as const },
            { verdict: "keep" as const, reason: "notExpired" as const },
          ),
          effects: [],
        })),
      },
      controls: {},
    });

    expect(verify(model).status).not.toBe("verified");
  });
});
