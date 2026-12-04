import { describe, expect, test } from "vitest";
import {
  TailorDBReplicationDestinationSchema,
  TailorDBReplicationSettingsSchema,
  TailorDBTypeReplicationSchema,
} from "./schema";

type ParseResult = { error?: { issues: { path: PropertyKey[]; message: string }[] } };

const issuesOf = (result: ParseResult) =>
  result.error?.issues.map(({ path, message }) => ({ path, message }));

describe("TailorDBReplicationDestinationSchema", () => {
  const destination = { name: "warehouse", bigquery: { project: "my-project", dataset: "events" } };

  test("accepts a destination the Platform accepts", () => {
    expect(TailorDBReplicationDestinationSchema.safeParse(destination).success).toBe(true);
  });

  test.each([
    [
      { name: "w" },
      {
        path: ["name"],
        message:
          "must be 2-63 lowercase letters, digits, or hyphens, starting and ending with a letter or digit",
      },
    ],
    [
      { bigquery: { project: "1project", dataset: "events" } },
      { path: ["bigquery", "project"], message: "must be a Google Cloud project ID" },
    ],
    [
      { bigquery: { project: "my-project", dataset: "my-events" } },
      { path: ["bigquery", "dataset"], message: "must be letters, digits, or underscores" },
    ],
    [
      { bigquery: { project: "my-project", dataset: "e".repeat(1025) } },
      { path: ["bigquery", "dataset"], message: "must be at most 1024 characters" },
    ],
  ])("rejects %o", (override, issue) => {
    expect(
      issuesOf(TailorDBReplicationDestinationSchema.safeParse({ ...destination, ...override })),
    ).toEqual([issue]);
  });
});

describe("TailorDBReplicationSettingsSchema", () => {
  test("rejects a table prefix the Platform rejects", () => {
    const result = TailorDBReplicationSettingsSchema.safeParse({
      destination: { name: "warehouse", bigquery: { project: "my-project", dataset: "events" } },
      tablePrefix: "1events_",
    });

    expect(issuesOf(result)).toEqual([
      {
        path: ["tablePrefix"],
        message: "must be 1-64 letters, digits, or underscores, not starting with a digit",
      },
    ]);
  });
});

describe("TailorDBTypeReplicationSchema", () => {
  test.each([
    [
      { excludeFields: [] },
      { path: ["excludeFields"], message: "must contain at least 1 item(s)" },
    ],
    [
      { includeFields: ["email", "email"] },
      { path: ["includeFields"], message: "repeated value must contain unique items" },
    ],
    [
      { excludeFields: ["Email"] },
      { path: ["excludeFields", 0], message: "must be a TailorDB field name" },
    ],
  ])("rejects %o", (replication, issue) => {
    expect(issuesOf(TailorDBTypeReplicationSchema.safeParse(replication))).toEqual([issue]);
  });
});
