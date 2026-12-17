import { describe, expect, test } from "vitest";
import {
  TAILORDB_PERMISSION_OPERATORS,
  createPermissionNormalizer,
  loggedInValue,
} from "./permission";

const loggedIn = { user: "_loggedIn" };

describe("loggedInValue", () => {
  test.each([
    ["= true", [loggedIn, "eq", true], true],
    ["operands reversed", [true, "eq", loggedIn], true],
    ["inequality with false", [loggedIn, "ne", false], true],
    ["reversed inequality with false", [false, "ne", loggedIn], true],
    ["membership in [true]", [loggedIn, "in", [true]], true],
    ["membership in [true, false]", [loggedIn, "in", [true, false]], true],
    ["exclusion from [false]", [loggedIn, "nin", [false]], true],
    ["equality with false", [loggedIn, "eq", false], false],
    ["inequality with true", [loggedIn, "ne", true], false],
    ["membership in [false]", [loggedIn, "in", [false]], false],
    ["exclusion from [true]", [loggedIn, "nin", [true]], false],
  ])("reads %s as its value for a logged-in user", (_name, condition, expected) => {
    expect(loggedInValue(condition)).toBe(expected);
  });

  test.each([
    [[loggedIn, "eq", "yes"]],
    [[loggedIn, "ne", "yes"]],
    [[[true], "in", loggedIn]],
    [[loggedIn, "in", true]],
    [[[true], "nin", loggedIn]],
    [[loggedIn, "hasAny", [true]]],
    [[{ user: "role" }, "eq", true]],
    [[true, "eq", { user: "role" }]],
    [[{ user: "role" }, "nin", [false]]],
    [[null, "eq", true]],
  ])("leaves %j unknown", (condition) => {
    expect(loggedInValue(condition)).toBeNull();
  });
});

describe("the permission formats", () => {
  const { normalizeActionPermission } = createPermissionNormalizer(TAILORDB_PERMISSION_OPERATORS);
  const operand = { field: "name", value: "x", userId: { user: "id" } };
  const rules = Object.keys(TAILORDB_PERMISSION_OPERATORS).flatMap((operator) =>
    (["field", "userId"] as const).flatMap((left) =>
      (["value", "userId"] as const).flatMap((right) =>
        [true, false].map((permit) => ({ operator, left, right, permit })),
      ),
    ),
  );

  test.each(rules)("normalize %j the same way in all three formats", (rule) => {
    const condition = [operand[rule.left], rule.operator, operand[rule.right]];
    const object = normalizeActionPermission({ conditions: [condition], permit: rule.permit });
    expect(normalizeActionPermission([...condition, rule.permit])).toEqual(object);
    expect(normalizeActionPermission([condition, rule.permit])).toEqual(object);
  });
});
