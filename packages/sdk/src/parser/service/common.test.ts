import { describe, expect, test } from "vitest";
import { resourceNameSchema } from "./common";

describe("resourceNameSchema", () => {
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
    expect(resourceNameSchema.safeParse(name).success).toBe(expected);
  });
});
