import { describe, expect, test } from "vitest";
import { collectForeignKeyReferences, collectForeignKeyTargets } from "./foreign-key-targets";

describe("collectForeignKeyTargets", () => {
  test("lists the tables that top-level fields point at, once each", () => {
    expect(
      collectForeignKeyTargets({
        ownerID: { foreignKeyType: "User" },
        creatorID: { foreignKeyType: "User" },
        productID: { foreignKeyType: "Product" },
        name: {},
      }),
    ).toEqual(["User", "Product"]);
  });

  test("includes the tables that fields inside a nested field point at", () => {
    expect(
      collectForeignKeyTargets({
        ownerID: { foreignKeyType: "User" },
        info: { fields: { managerID: { foreignKeyType: "Manager" } } },
      }),
    ).toEqual(["User", "Manager"]);
  });

  test("includes the tables that fields inside a nested array point at", () => {
    expect(
      collectForeignKeyTargets({
        lines: { fields: { assigneeID: { foreignKeyType: "User" } } },
      }),
    ).toEqual(["User"]);
  });
});

describe("collectForeignKeyReferences", () => {
  test("keeps the referenced field of a reference inside a nested field", () => {
    expect(
      collectForeignKeyReferences({
        ownerID: { foreignKeyType: "User", required: true },
        info: {
          required: true,
          fields: {
            ownerCode: { foreignKeyType: "User", foreignKeyField: "code", required: true },
          },
        },
      }),
    ).toEqual([
      { table: "User", path: "ownerID", required: true },
      { table: "User", field: "code", path: "info.ownerCode", required: true },
    ]);
  });

  test("treats a reference as optional when its field or a nested field around it is optional", () => {
    expect(
      collectForeignKeyReferences({
        ownerID: { foreignKeyType: "User", required: false },
        info: {
          required: false,
          fields: { managerID: { foreignKeyType: "User", required: true } },
        },
      }).map((reference) => reference.required),
    ).toEqual([false, false]);
  });

  test("names each reference by its dotted path through nested fields", () => {
    expect(
      collectForeignKeyReferences({
        a: { fields: { b: { fields: { parentID: { foreignKeyType: "Node" } } } } },
      }).map((reference) => reference.path),
    ).toEqual(["a.b.parentID"]);
  });
});
