import * as c from "@toiroakr/chisel/full";
import { describe, expect, test } from "vitest";
import { mockOperatorClient } from "#/cli/shared/test-helpers/operator-client";
import {
  decodeExpiresAt,
  encodeExpiresAt,
  expiresAtLabelKey,
  fetchWorkspaceExpiry,
  readWorkspaceExpiry,
  reportedExpiry,
  workspaceTrn,
  type WorkspaceExpiryRead,
} from "./expiry";
import { readWorkspaceExpiryExamples } from "./test-helpers/expiry";

const NOW = new Date("2026-09-07T12:00:00Z");

describe("workspaceTrn", () => {
  test("addresses the workspace itself, without a resource segment", () => {
    expect(workspaceTrn("9cbd2f25-d293-459b-856e-6132844383d8")).toBe(
      "trn:v1:workspace:9cbd2f25-d293-459b-856e-6132844383d8",
    );
  });
});

describe("encodeExpiresAt", () => {
  test("produces a value the platform's label constraint accepts", () => {
    const value = encodeExpiresAt(NOW);

    expect(value).toBe("s-1788782400");
    expect(value).toMatch(/^$|^[a-z][a-z0-9_-]{0,62}$/);
  });

  test("round-trips through decodeExpiresAt at second resolution", () => {
    expect(decodeExpiresAt(encodeExpiresAt(NOW))).toEqual(NOW);
  });

  test("truncates sub-second precision down, never past the recorded expiry", () => {
    const value = encodeExpiresAt(new Date(NOW.getTime() + 999));

    expect(decodeExpiresAt(value)).toEqual(NOW);
  });
});

describe("decodeExpiresAt", () => {
  test.for([
    ["absent", undefined],
    ["empty", ""],
    ["unprefixed epoch", "1788782400"],
    ["an ISO timestamp", "2026-09-07t12-00-00z"],
    ["a wrong prefix", "x-1788782400"],
    ["a non-numeric payload", "s-later"],
    ["a payload beyond the safe integer range", "s-99999999999999999"],
  ])("rejects %s", ([, value]) => {
    expect(decodeExpiresAt(value)).toBeUndefined();
  });
});

describe("readWorkspaceExpiry", () => {
  test("reads the recorded instant as written, whether or not it has passed", () => {
    const past = new Date(NOW.getTime() - 1000);
    const future = new Date(NOW.getTime() + 1000);

    expect(readWorkspaceExpiry({ [expiresAtLabelKey]: encodeExpiresAt(past) })).toEqual({
      state: "recorded",
      expiresAt: past,
    });
    expect(readWorkspaceExpiry({ [expiresAtLabelKey]: encodeExpiresAt(future) })).toEqual({
      state: "recorded",
      expiresAt: future,
    });
  });

  test.for([
    ["no labels at all", undefined],
    ["other labels only", { "sdk-name": "app" }],
    ["an empty value", { [expiresAtLabelKey]: "" }],
  ])("reports %s as unset", ([, labels]) => {
    expect(readWorkspaceExpiry(labels as Record<string, string> | undefined)).toEqual({
      state: "unset",
    });
  });

  test("reports a value this CLI could not have written as invalid", () => {
    expect(readWorkspaceExpiry({ [expiresAtLabelKey]: "yesterday" })).toEqual({
      state: "invalid",
      value: "yesterday",
    });
  });
});

describe("fetchWorkspaceExpiry", () => {
  test("reads the expiry from the workspace's own TRN", async () => {
    const client = mockOperatorClient({
      getMetadata: {
        metadata: {
          labels: { [expiresAtLabelKey]: encodeExpiresAt(new Date(NOW.getTime() - 1000)) },
        },
      },
      setMetadata: {},
    });

    const result = await fetchWorkspaceExpiry(client, "ws-1");

    expect(client.getMetadata).toHaveBeenCalledWith({ trn: "trn:v1:workspace:ws-1" });
    expect(result).toEqual({
      expiry: { state: "recorded", expiresAt: new Date(NOW.getTime() - 1000) },
    });
  });

  test("reports a failed read as an error rather than an absent expiry", async () => {
    const client = mockOperatorClient({
      getMetadata: () => Promise.reject(new Error("permission denied")),
      setMetadata: {},
    });

    const result = await fetchWorkspaceExpiry(client, "ws-1");

    expect(result).toEqual({ error: new Error("permission denied") });
    expect(result).not.toHaveProperty("expiry");
  });
});

describe("reportedExpiry", () => {
  test.for([
    ["a recorded expiry", { expiry: { state: "recorded", expiresAt: NOW } }, NOW.toISOString()],
    ["no recorded expiry", { expiry: { state: "unset" } }, null],
    [
      "a value this CLI could not have written",
      { expiry: { state: "invalid", value: "x" } },
      "invalid",
    ],
    ["a failed read", { error: new Error("permission denied") }, "unavailable"],
  ] as const)("reports %s as %s", ([, read, expected]) => {
    expect(reportedExpiry(read as WorkspaceExpiryRead)).toBe(expected);
  });
});

describe("readWorkspaceExpiry examples", () => {
  test("answers as every example row says", async () => {
    const outcome = await c.test(readWorkspaceExpiryExamples, (input) => ({
      result: readWorkspaceExpiry(input.labels === "absent" ? undefined : input.values),
      effects: [],
    }));

    expect(outcome).toStrictEqual({ failures: [], skipped: [] });
  });
});
