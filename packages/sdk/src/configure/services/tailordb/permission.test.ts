import { assertType, describe, expectTypeOf, test } from "vitest";
import type { PermissionCondition } from "./permission";

describe("tailordb permission types", () => {
  type User = {
    id: string;
    roles: string[];
    isAdmin: boolean;
  };

  describe("record level", () => {
    test("literal values - string and boolean", () => {
      // String literals
      assertType<PermissionCondition>(["string", "=", "string"]);
      assertType<PermissionCondition>(["string", "in", ["string"]]);
      // @ts-expect-error Type mismatch: string vs boolean
      assertType<PermissionCondition>(["string", "=", true]);
      // @ts-expect-error Type mismatch: string vs boolean[]
      assertType<PermissionCondition>(["string", "in", [true]]);

      // Boolean literals
      assertType<PermissionCondition>([true, "=", false]);
      assertType<PermissionCondition>([true, "in", [true]]);
      // @ts-expect-error Type mismatch: boolean vs string
      assertType<PermissionCondition>([true, "=", "string"]);
      // @ts-expect-error Type mismatch: boolean vs string[]
      assertType<PermissionCondition>([true, "in", ["string"]]);
    });

    test("user operand - string field", () => {
      assertType<PermissionCondition<"record", User>>([{ user: "id" }, "=", "u_123"]);
      assertType<PermissionCondition<"record", User>>(["u_123", "=", { user: "id" }]);
      // @ts-expect-error Type mismatch: string field vs boolean value
      assertType<PermissionCondition<"record", User>>([{ user: "id" }, "=", true]);
    });

    test("user operand - boolean field", () => {
      assertType<PermissionCondition<"record", User>>([{ user: "isAdmin" }, "=", true]);
      assertType<PermissionCondition<"record", User>>([false, "=", { user: "isAdmin" }]);
      // @ts-expect-error Type mismatch: boolean field vs string value
      assertType<PermissionCondition<"record", User>>([{ user: "isAdmin" }, "=", "string"]);
    });

    test("user operand - array field", () => {
      assertType<PermissionCondition<"record", User>>(["MANAGER", "in", { user: "roles" }]);
      // @ts-expect-error Type mismatch: string[] field vs string field
      assertType<PermissionCondition<"record", User>>(["MANAGER", "in", { user: "id" }]);
    });
  });

  describe("hasAny operator", () => {
    test("string array operands", () => {
      assertType<PermissionCondition>([["a", "b"], "hasAny", ["c", "d"]]);
      assertType<PermissionCondition>([["a"], "not hasAny", ["b"]]);
      // @ts-expect-error Type mismatch: scalar string vs string[] expected
      assertType<PermissionCondition>(["a", "hasAny", ["b"]]);
      // @ts-expect-error Type mismatch: scalar string vs string[] expected
      assertType<PermissionCondition>([["a"], "hasAny", "b"]);
    });

    test("user string array operand", () => {
      assertType<PermissionCondition<"record", User>>([
        { user: "roles" },
        "hasAny",
        ["admin", "manager"],
      ]);
      assertType<PermissionCondition<"record", User>>([["admin"], "hasAny", { user: "roles" }]);
      // @ts-expect-error Type mismatch: string field vs string[] expected
      assertType<PermissionCondition<"record", User>>([{ user: "id" }, "hasAny", ["admin"]]);
      // @ts-expect-error Type mismatch: string field vs string[] expected
      assertType<PermissionCondition<"record", User>>([["admin"], "hasAny", { user: "id" }]);
    });
  });

  describe("common pitfalls", () => {
    test("array field must be on RHS, not LHS when using 'in' operator", () => {
      assertType<PermissionCondition<"record", User>>(["MANAGER", "in", { user: "roles" }]);

      // Common mistake: array field on LHS (this was an actual bug)
      // @ts-expect-error Array field must be on RHS, not LHS
      assertType<PermissionCondition<"record", User>>([{ user: "roles" }, "in", "MANAGER"]);
    });
  });
});

describe("tailordb permission types with optional user attribute fields", () => {
  type OptionalUser = {
    role?: string;
    permissions?: string[];
    isAdmin?: boolean;
    flags?: boolean[];
  };

  test("user operand accepts keys derived from optional fields", () => {
    assertType<PermissionCondition<"record", OptionalUser>>([{ user: "role" }, "=", "ADMIN"]);
    assertType<PermissionCondition<"record", OptionalUser>>([{ user: "isAdmin" }, "=", true]);
    assertType<PermissionCondition<"record", OptionalUser>>(["a", "in", { user: "permissions" }]);
    assertType<PermissionCondition<"record", OptionalUser>>([true, "in", { user: "flags" }]);
  });

  test("does not leak undefined into user operand keys", () => {
    type UserOperandKeys = Extract<
      PermissionCondition<"record", OptionalUser>[0],
      { user: unknown }
    >["user"];
    expectTypeOf<undefined>().not.toExtend<UserOperandKeys>();
  });
});
