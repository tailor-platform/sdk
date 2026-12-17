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

const readWorkspaceExpiryBehavior = c.behavior("read-workspace-expiry", {
  input: ExpiryInput,
  result: ExpiryResult,
});

export const readWorkspaceExpiryExamples = c.examples(readWorkspaceExpiryBehavior, {
  "no labels at all is unset": {
    given: { labels: "absent" },
    expect: { state: "unset" },
  },
  "labels without the expiry key are unset": {
    given: { labels: "present", values: { "sdk-name": "app" } },
    expect: { state: "unset" },
  },
  "an empty expiry value is unset": {
    given: { labels: "present", values: { "sdk-expires-at": "" } },
    expect: { state: "unset" },
  },
  "an epoch in the past is recorded as that instant": {
    given: { labels: "present", values: { "sdk-expires-at": "s-1788782399" } },
    expect: { state: "recorded", expiresAt: new Date("2026-09-07T11:59:59Z") },
  },
  "an epoch in the future is recorded as that instant": {
    given: { labels: "present", values: { "sdk-expires-at": "s-1788782401" } },
    expect: { state: "recorded", expiresAt: new Date("2026-09-07T12:00:01Z") },
  },
  "a value this CLI could not have written is invalid": {
    given: { labels: "present", values: { "sdk-expires-at": "yesterday" } },
    expect: { state: "invalid", value: "yesterday" },
  },
  "an epoch with more digits than the label format allows is invalid": {
    given: { labels: "present", values: { "sdk-expires-at": "s-99999999999999999" } },
    expect: { state: "invalid", value: "s-99999999999999999" },
  },
  "an epoch too large to be a valid Date is invalid": {
    given: { labels: "present", values: { "sdk-expires-at": "s-999999999999999" } },
    expect: { state: "invalid", value: "s-999999999999999" },
  },
  "an invalid value is reported exactly as written, without Unicode normalization": {
    given: { labels: "present", values: { "sdk-expires-at": "é" } },
    expect: { state: "invalid", value: "é" },
  },
});
