import * as path from "pathe";
import { describe, expect, test } from "vitest";
import { isCLIError } from "#/cli/errors/errors";
import { db } from "#/configure/services/tailordb/index";
import { parseTypes } from "#/parser/service/tailordb/index";
import { toSchemaOutputs } from "#/utils/test/internal";
import {
  assertNoResolverNameConflicts,
  type AssertNoResolverNameConflictsParams,
} from "./name-conflicts";
import type { GqlOperations } from "#/types/tailordb.generated";

type Table = { name: string };

const ITEM_OPERATIONS = [
  "query item",
  "query items",
  "query itemBy",
  "query aggregateItems",
  "mutation createItem",
  "mutation updateItem",
  "mutation deleteItem",
  "mutation bulkUpsertItems",
  "mutation bulkUpsertItemsBy",
];
const FEATURES = { aggregation: true, bulkUpsert: true } as const;

const uniqueTitle = { title: db.string().unique() };
const twoFields = { left: db.string(), right: db.string() };

function tailorDBService(namespace: string, tables: Table[], gqlOperations?: GqlOperations) {
  return {
    namespace,
    config: { files: [], ...(gqlOperations && { gqlOperations }) },
    types: parseTypes(
      toSchemaOutputs(Object.fromEntries(tables.map((table) => [table.name, table]))),
      namespace,
    ),
    typeSourceInfo: Object.fromEntries(
      tables.map(({ name }) => [
        name,
        { filePath: path.resolve(`tables/${name}.ts`), exportName: "table" },
      ]),
    ),
  };
}

function resolverService(namespace: string, operations: string[]) {
  return {
    namespace,
    resolvers: Object.fromEntries(
      operations.map((entry) => {
        const [operation, name] = entry.split(" ");
        return [path.resolve(`resolvers/${name}.ts`), { operation, name }];
      }),
    ),
    pluginIdByFile: {},
  } as unknown as AssertNoResolverNameConflictsParams["resolverServices"][number];
}

function authService(name: string, userProfile?: object) {
  return {
    config: { name, userProfile },
  } as unknown as AssertNoResolverNameConflictsParams["authServices"][number];
}

function check(params: Partial<AssertNoResolverNameConflictsParams>): void {
  assertNoResolverNameConflicts({
    config: { name: "app" },
    tailorDBServices: [],
    resolverServices: [],
    authServices: [],
    ...params,
  });
}

function refused(params: Partial<AssertNoResolverNameConflictsParams>): string[] {
  try {
    check(params);
  } catch (error) {
    if (!isCLIError(error)) throw error;
    const { conflicts } = error.context as { conflicts: { operation: string; name: string }[] };
    return conflicts.map(({ operation, name }) => `${operation} ${name}`);
  }
  return [];
}

describe("assertNoResolverNameConflicts", () => {
  test.each<[string, Table, GqlOperations | undefined, string[]]>([
    ["every feature on", db.table("Item", uniqueTitle).features(FEATURES), undefined, []],
    [
      "no features",
      db.table("Item", uniqueTitle),
      undefined,
      ["query aggregateItems", "mutation bulkUpsertItems", "mutation bulkUpsertItemsBy"],
    ],
    [
      "no unique field",
      db.table("Item", { title: db.string() }).features(FEATURES),
      undefined,
      ["query itemBy"],
    ],
    [
      "read off",
      db.table("Item", uniqueTitle).features({ ...FEATURES, gqlOperations: { read: false } }),
      undefined,
      ["query item", "query items", "query itemBy", "query aggregateItems"],
    ],
    [
      "create off",
      db.table("Item", uniqueTitle).features({ ...FEATURES, gqlOperations: { create: false } }),
      undefined,
      ["mutation createItem"],
    ],
    [
      "update off",
      db.table("Item", uniqueTitle).features({ ...FEATURES, gqlOperations: { update: false } }),
      undefined,
      ["mutation updateItem"],
    ],
    [
      "create and update off",
      db
        .table("Item", uniqueTitle)
        .features({ ...FEATURES, gqlOperations: { create: false, update: false } }),
      undefined,
      [
        "mutation createItem",
        "mutation updateItem",
        "mutation bulkUpsertItems",
        "mutation bulkUpsertItemsBy",
      ],
    ],
    [
      "delete off in the namespace",
      db.table("Item", uniqueTitle).features(FEATURES),
      { delete: false },
      ["mutation deleteItem"],
    ],
    [
      "the table's own setting in place of the namespace's",
      db.table("Item", uniqueTitle).features({ ...FEATURES, gqlOperations: { delete: false } }),
      { read: false },
      ["mutation deleteItem"],
    ],
  ])("refuses the operations generated with %s", (_, table, gqlOperations, free) => {
    expect(
      refused({
        tailorDBServices: [tailorDBService("main", [table], gqlOperations)],
        resolverServices: [resolverService("api", ITEM_OPERATIONS)],
      }).toSorted(),
    ).toEqual(ITEM_OPERATIONS.filter((operation) => !free.includes(operation)).toSorted());
  });

  test("finds the unique field of the `By` query in indexes and 1-1 relations, not inside objects", () => {
    const pair = db.table("Pair", twoFields).indexes({ fields: ["left", "right"], unique: true });
    const plain = db.table("Plain", twoFields).indexes({ fields: ["left", "right"] });
    const detail = db.table("Detail", {
      pairId: db.uuid().relation({ type: "1-1", toward: { table: pair } }),
    });
    const nested = db.table("Nested", { address: db.object({ code: db.string().unique() }) });

    expect(
      refused({
        tailorDBServices: [tailorDBService("main", [pair, plain, detail, nested])],
        resolverServices: [
          resolverService("api", [
            "query pairBy",
            "query plainBy",
            "query detailBy",
            "query nestedBy",
          ]),
        ],
      }),
    ).toEqual(["query detailBy", "query pairBy"]);
  });

  test("compares the names the Platform derives, on the same root type only", () => {
    const fields = { title: db.string() };

    expect(
      refused({
        tailorDBServices: [
          tailorDBService("main", [
            db.table("SKU", fields),
            db.table(["Snake", "all_SNAKE_rows"], fields).features(FEATURES),
          ]),
        ],
        resolverServices: [
          resolverService("api", [
            "query sKU",
            "query sku",
            "query SKU",
            "mutation sKUs",
            "query createSKU",
            "mutation createSnake",
            "query allSnakeRows",
            "query aggregateAllSnakeRows",
            "mutation bulkUpsertAllSnakeRows",
          ]),
        ],
      }),
    ).toEqual([
      "mutation bulkUpsertAllSnakeRows",
      "mutation createSnake",
      "query aggregateAllSnakeRows",
      "query allSnakeRows",
      "query sKU",
    ]);
  });

  test("refuses the `me` query beside an Auth service with a user profile", () => {
    const resolverServices = [resolverService("api", ["query me"])];

    expect(refused({ resolverServices, authServices: [authService("main-auth")] })).toEqual([]);
    expect(() => check({ resolverServices, authServices: [authService("main-auth", {})] })).toThrow(
      expect.objectContaining({
        message:
          "Resolver names conflict with generated GraphQL operations:\n" +
          '  - query "me" in resolvers/me.ts (namespace "api"): generated for Auth service "main-auth"',
        suggestion: "Rename each resolver.",
      }),
    );
  });

  test("compares only services that one application of a workspace config lists", () => {
    const services = {
      tailorDBServices: [tailorDBService("main", [db.table("Item", uniqueTitle)])],
      resolverServices: [resolverService("api", ["query item", "query me"])],
      authServices: [authService("main-auth", {})],
    };
    const app = { db: [], resolver: [] };

    expect(
      refused({
        ...services,
        config: {
          apps: {
            shop: { ...app, db: ["main"], auth: "main-auth" },
            backoffice: { ...app, resolver: ["api"] },
          },
        },
      }),
    ).toEqual([]);
    expect(
      refused({
        ...services,
        config: {
          apps: {
            shop: { db: ["main"], resolver: ["api"] },
            backoffice: { ...app, resolver: ["api"], auth: "main-auth" },
            partner: { db: ["main"], resolver: ["api"] },
          },
        },
      }),
    ).toEqual(["query item", "query me"]);
  });

  test("reports every conflict in one error, sorted, with both definitions", () => {
    const service = tailorDBService("main", [
      db.table("Item", uniqueTitle),
      db.table("ItemLog", uniqueTitle),
    ]);

    expect(() =>
      check({
        tailorDBServices: [
          {
            ...service,
            typeSourceInfo: {
              ...service.typeSourceInfo,
              ItemLog: {
                exportName: "itemLog",
                pluginId: "audit",
                pluginImportPath: "audit",
                originalFilePath: "",
                originalExportName: "",
              },
            },
          },
        ],
        resolverServices: [
          resolverService("api", [
            "query me",
            "query items",
            "query itemLog",
            "mutation deleteItem",
          ]),
        ],
        authServices: [authService("main-auth", {})],
      }),
    ).toThrow(
      expect.objectContaining({
        code: "RESOLVER_NAME_CONFLICT",
        message:
          "Resolver names conflict with generated GraphQL operations:\n" +
          '  - mutation "deleteItem" in resolvers/deleteItem.ts (namespace "api"): generated for table "Item" in tables/Item.ts (namespace "main")\n' +
          '  - query "itemLog" in resolvers/itemLog.ts (namespace "api"): generated for table "ItemLog" (namespace "main", plugin audit)\n' +
          '  - query "items" in resolvers/items.ts (namespace "api"): generated for table "Item" in tables/Item.ts (namespace "main")\n' +
          '  - query "me" in resolvers/me.ts (namespace "api"): generated for Auth service "main-auth"',
        suggestion:
          "Rename each resolver, or turn the table's operation off in its `.features()` or in the namespace's `gqlOperations`. A table's `gqlOperations` replaces the namespace's, so repeat what that one turns off.",
        context: {
          conflicts: [
            {
              operation: "mutation",
              name: "deleteItem",
              namespace: "api",
              file: path.resolve("resolvers/deleteItem.ts"),
              generatedFor: {
                kind: "tailordb-type",
                name: "Item",
                namespace: "main",
                file: path.resolve("tables/Item.ts"),
                exportName: "table",
              },
            },
            expect.objectContaining({ name: "itemLog" }),
            expect.objectContaining({ name: "items" }),
            expect.objectContaining({ generatedFor: { kind: "auth", name: "main-auth" } }),
          ],
        },
      }),
    );
  });
});
