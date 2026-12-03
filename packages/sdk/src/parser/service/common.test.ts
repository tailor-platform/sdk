import { CreateTailorDBServiceRequestSchema } from "@tailor-platform/tailor-proto/tailordb_pb";
import { describe, expect, test } from "vitest";
import { nameSchema, staticWebsitePlaceholderName, withPlaceholderOriginsStandIn } from "./common";

describe("nameSchema", () => {
  const schema = nameSchema(CreateTailorDBServiceRequestSchema.field.namespaceName);

  test.each([
    ["3 characters", "abc", true],
    ["63 characters", `a${"b".repeat(62)}`, true],
    ["digits and inner hyphens", "1-db-2", true],
    ["2 characters", "db", false],
    ["64 characters", `a${"b".repeat(63)}`, false],
    ["uppercase", "Main-db", false],
    ["an underscore", "main_db", false],
    ["a leading hyphen", "-main", false],
    ["a trailing hyphen", "main-", false],
  ])("%s → %s", (_case, name, expected) => {
    expect(schema.safeParse(name).success).toBe(expected);
  });

  test("states the rule in words", () => {
    expect(schema.safeParse("Main_DB").error?.issues[0]?.message).toBe(
      "must be 3-63 lowercase letters, digits, or hyphens, starting and ending with a letter or digit",
    );
  });
});

describe("static website origin placeholders", () => {
  test.each([
    ["my-frontend:url", "my-frontend"],
    ["My_Frontend:url", undefined],
    ["my-frontend", undefined],
    ["https://app.example.com", undefined],
  ])("%s names %s", (origin, name) => {
    expect(staticWebsitePlaceholderName(origin)).toBe(name);
  });

  test("stand in for each placeholder with an origin of its own", () => {
    expect(
      withPlaceholderOriginsStandIn(["site-a:url", "https://app.example.com", "site-b:url"]),
    ).toEqual([
      "https://site-a.placeholder.invalid",
      "https://app.example.com",
      "https://site-b.placeholder.invalid",
    ]);
  });
});
