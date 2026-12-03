import { describe, expect, test } from "vitest";
import { loggedInValue } from "./permission";

const loggedIn = { user: "_loggedIn" };

describe("loggedInValue", () => {
  test.each([
    [[loggedIn, "eq", true], true],
    [[false, "eq", loggedIn], false],
    [[loggedIn, "ne", false], true],
    [[loggedIn, "in", [true, false]], true],
    [[loggedIn, "nin", [true]], false],
  ])("reads %j as %s for a logged-in user", (condition, expected) => {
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
