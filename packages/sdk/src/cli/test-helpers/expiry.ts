import * as c from "@toiroakr/chisel/full";

const ExpiryInput = c.variants("labels", {
  absent: c.object({}),
  present: c.object({ values: c.record(c.rawString()) }),
});

const ExpiryResult = c.variants("state", {
  recorded: c.object({ expiresAt: c.jsDate() }),
  unset: c.object({}),
  invalid: c.object({ value: c.rawString() }),
});

const NoEffects = c.variants("type", { none: c.object({}) });

const readWorkspaceExpiryBehavior = c.behavior("read-workspace-expiry", {
  input: ExpiryInput,
  result: ExpiryResult,
  effects: NoEffects,
});

export const readWorkspaceExpiryExamples = c.examples(readWorkspaceExpiryBehavior, {
  "no labels at all is unset": {
    given: { labels: "absent" },
    expect: { result: { state: "unset" }, effects: [] },
  },
  "labels without the expiry key are unset": {
    given: { labels: "present", values: { "sdk-name": "app" } },
    expect: { result: { state: "unset" }, effects: [] },
  },
  "an empty expiry value is unset": {
    given: { labels: "present", values: { "sdk-expires-at": "" } },
    expect: { result: { state: "unset" }, effects: [] },
  },
  "an epoch in the past is recorded as that instant": {
    given: { labels: "present", values: { "sdk-expires-at": "s-1788782399" } },
    expect: {
      result: { state: "recorded", expiresAt: new Date("2026-09-07T11:59:59Z") },
      effects: [],
    },
  },
  "an epoch in the future is recorded as that instant": {
    given: { labels: "present", values: { "sdk-expires-at": "s-1788782401" } },
    expect: {
      result: { state: "recorded", expiresAt: new Date("2026-09-07T12:00:01Z") },
      effects: [],
    },
  },
  "a value this CLI could not have written is invalid": {
    given: { labels: "present", values: { "sdk-expires-at": "yesterday" } },
    expect: { result: { state: "invalid", value: "yesterday" }, effects: [] },
  },
  "an epoch with more digits than the label format allows is invalid": {
    given: { labels: "present", values: { "sdk-expires-at": "s-99999999999999999" } },
    expect: { result: { state: "invalid", value: "s-99999999999999999" }, effects: [] },
  },
  "an epoch too large to be a valid Date is invalid": {
    given: { labels: "present", values: { "sdk-expires-at": "s-999999999999999" } },
    expect: { result: { state: "invalid", value: "s-999999999999999" }, effects: [] },
  },
  "an invalid value is reported exactly as written, without Unicode normalization": {
    given: { labels: "present", values: { "sdk-expires-at": "é" } },
    expect: { result: { state: "invalid", value: "é" }, effects: [] },
  },
});
