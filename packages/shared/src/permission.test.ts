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

describe("createPermissionNormalizer", () => {
  const { normalizeActionPermission } = createPermissionNormalizer(TAILORDB_PERMISSION_OPERATORS);

  test("maps the user id operand in the single-condition shorthand", () => {
    expect(normalizeActionPermission([{ user: "id" }, "=", "x", true])).toEqual({
      conditions: [[{ user: "_id" }, "eq", "x"]],
      permit: "allow",
    });
  });
});
