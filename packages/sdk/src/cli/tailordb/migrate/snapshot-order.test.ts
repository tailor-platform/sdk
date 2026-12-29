import { describe, expect, test } from "vitest";
import { withLocalOrder } from "./snapshot-order";

describe("withLocalOrder", () => {
  const tableWith = (...names: string[]) => ({
    name: "User",
    pluralForm: "Users",
    fields: Object.fromEntries(names.map((name) => [name, { type: "string", required: true }])),
  });

  test("puts the fields the local table lacks last", () => {
    const ordered = withLocalOrder(tableWith("gone", "a", "b"), tableWith("b", "a"));

    expect(Object.keys(ordered.fields)).toEqual(["b", "a", "gone"]);
  });
});
