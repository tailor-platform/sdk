import * as c from "@toiroakr/chisel/full";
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
  type Operator = keyof typeof TAILORDB_PERMISSION_OPERATORS;
  const { normalizeActionPermission } = createPermissionNormalizer<Operator, unknown>(
    TAILORDB_PERMISSION_OPERATORS,
  );
  const normalize = (raw: unknown) => JSON.stringify(normalizeActionPermission(raw));
  const operand = { field: "name", value: "x", userId: { user: "id" } };

  const Formats = c.behavior("permission formats", {
    input: c.object({
      left: c.enum(["field", "userId"]),
      operator: c.enum(Object.keys(TAILORDB_PERMISSION_OPERATORS) as [Operator, ...Operator[]]),
      right: c.enum(["value", "userId"]),
      permit: c.boolean(),
    }),
    result: c.object({ object: c.string(), single: c.string(), array: c.string() }),
    ensures: (clause) => [
      clause.always("an allowing rule normalizes alike in all three formats", (rule, v) =>
        c.implies(rule.permit.$eq(true), c.and(v.single.$eq(v.object), v.array.$eq(v.object))),
      ),
      clause.always("a denying rule normalizes alike in all three formats", (rule, v) =>
        c.implies(rule.permit.$eq(false), c.and(v.single.$eq(v.object), v.array.$eq(v.object))),
      ),
    ],
  });

  test("normalize a rule the same way in all three formats", () => {
    const formats = c.implement(Formats, {
      model: {
        kind: "callback",
        id: "permission formats",
        run: (rule) => {
          const condition = [operand[rule.left], rule.operator, operand[rule.right]];
          return {
            result: {
              object: normalize({ conditions: [condition], permit: rule.permit }),
              single: normalize([...condition, rule.permit]),
              array: normalize([condition, rule.permit]),
            },
            effects: [],
          };
        },
      },
    });
    expect(c.verify(formats)).toMatchObject({ status: "verified" });
  });
});
