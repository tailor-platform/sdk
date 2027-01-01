import * as path from "pathe";
import { describe, expect, test } from "vitest";
import { assertDefined } from "#/utils/assert";
import { seedPlugin } from "./index";
import type { TailorDBType } from "#/parser/service/tailordb/types";
import type { GeneratorAuthInput } from "#/plugin/types";

describe("seedPlugin", () => {
  test("generates the schema files and their imports in a relative distPath under the config's directory", async () => {
    const configPath = "/proj/app/tailor.config.ts";
    const plugin = seedPlugin({ distPath: "./seed" });
    const onTailorDBReady = assertDefined(plugin.onTailorDBReady, "onTailorDBReady missing");

    const result = await onTailorDBReady({
      tailordb: [
        {
          namespace: "main",
          tables: {
            User: { name: "User", fields: { id: { config: {} } } } as unknown as TailorDBType,
          },
          sourceInfo: new Map([
            ["User", { filePath: "/proj/app/tailordb/user.ts", exportName: "user" }],
          ]),
          pluginAttachments: new Map(),
        },
      ],
      auths: {},
      baseDir: "/proj/.tailor/generated/seed",
      configPath,
      pluginConfig: { distPath: "./seed" },
    });

    const schema = assertDefined(
      result.files.find((file) => file.path.endsWith("User.schema.ts")),
      "User schema file missing",
    );
    expect(path.resolve(path.dirname(configPath), schema.path)).toBe(
      "/proj/app/seed/data/User.schema.ts",
    );
    expect(schema.content).toContain('from "../../tailordb/user"');
  });

  test("names the data and schema files of a table several namespaces define after its namespace", async () => {
    const configPath = "/proj/app/tailor.config.ts";
    const table = (name: string, fields: Record<string, unknown> = {}) =>
      ({ name, fields: { id: { config: {} }, ...fields } }) as unknown as TailorDBType;
    const plugin = seedPlugin({ distPath: "./seed" });

    const result = await assertDefined(
      plugin.onTailorDBReady,
      "onTailorDBReady missing",
    )({
      tailordb: [
        {
          namespace: "shop-db",
          tables: {
            Customer: table("Customer"),
            Order: table("Order", {
              customerId: { config: {}, relation: { targetType: "Customer", key: "id" } },
            }),
          },
          sourceInfo: new Map([
            ["Customer", { filePath: "/proj/app/shop/customer.ts", exportName: "customer" }],
            ["Order", { filePath: "/proj/app/shop/order.ts", exportName: "order" }],
          ]),
          pluginAttachments: new Map(),
        },
        {
          namespace: "crm-db",
          tables: { Customer: table("Customer", { email: { config: {} } }) },
          sourceInfo: new Map([
            ["Customer", { filePath: "/proj/app/crm/customer.ts", exportName: "customer" }],
          ]),
          pluginAttachments: new Map(),
        },
      ],
      auths: {
        "crm-auth": {
          name: "crm-auth",
          idProvider: { kind: "BuiltInIdP", namespace: "crm-idp" },
          userProfile: { tableName: "Customer", namespace: "crm-db", usernameField: "email" },
        } as unknown as GeneratorAuthInput,
      },
      baseDir: "/proj/.tailor/generated/seed",
      configPath,
      pluginConfig: { distPath: "./seed" },
    });

    const files = new Map(result.files.map((file) => [path.basename(file.path), file.content]));
    expect([...files.keys()].toSorted()).toEqual([
      "Order.jsonl",
      "Order.schema.ts",
      "_User.jsonl",
      "_User.schema.ts",
      "crm-db.Customer.jsonl",
      "crm-db.Customer.schema.ts",
      "shop-db.Customer.jsonl",
      "shop-db.Customer.schema.ts",
    ]);
    expect(files.get("Order.schema.ts")).toContain(
      '{"column":"customerId","references":{"table":"shop-db.Customer","column":"id"}}',
    );
    expect(files.get("crm-db.Customer.schema.ts")).toContain('"table":"_User"');
    expect(files.get("shop-db.Customer.schema.ts")).not.toContain('"table":"_User"');
    expect(files.get("_User.schema.ts")).toContain('table: "crm-db.Customer"');
  });

  test("asks getGeneratedTable for a plugin table of the namespace the plugin generated it for", async () => {
    const plugin = seedPlugin({ distPath: "./seed" });

    const result = await assertDefined(
      plugin.onTailorDBReady,
      "onTailorDBReady missing",
    )({
      tailordb: [
        {
          namespace: "crm-db",
          tables: {
            AuditLog: {
              name: "AuditLog",
              fields: { id: { config: {} } },
            } as unknown as TailorDBType,
          },
          sourceInfo: new Map([
            [
              "AuditLog",
              {
                exportName: "AuditLog",
                pluginId: "audit-plugin",
                pluginImportPath: "@example/audit-plugin",
                originalFilePath: "",
                originalExportName: "",
                generatedTableKind: "auditLog",
              },
            ],
          ]),
          pluginAttachments: new Map(),
        },
      ],
      auths: {},
      baseDir: "/proj/.tailor/generated/seed",
      configPath: "/proj/app/tailor.config.ts",
      pluginConfig: { distPath: "./seed" },
    });

    const schema = assertDefined(
      result.files.find((file) => file.path.endsWith("AuditLog.schema.ts")),
      "AuditLog schema file missing",
    );
    expect(schema.content).toContain(
      'getGeneratedTable(configPath, "audit-plugin", null, "auditLog", "crm-db")',
    );
  });

  const builtInIdpAuth = (name: string, idp: string, namespace?: string) =>
    ({
      name,
      idProvider: { kind: "BuiltInIdP", namespace: idp },
      userProfile: { tableName: "User", usernameField: "email", namespace },
    }) as unknown as GeneratorAuthInput;
  const run = (auths: Record<string, GeneratorAuthInput>) => {
    const plugin = seedPlugin({ distPath: "./seed" });
    return assertDefined(
      plugin.onTailorDBReady,
      "onTailorDBReady missing",
    )({
      tailordb: [],
      auths,
      baseDir: "/proj/.tailor/generated/seed",
      configPath: "/proj/app/tailor.config.ts",
      pluginConfig: { distPath: "./seed" },
    });
  };

  test("generates the IdP user files from the only Auth service that uses a built-in IdP", async () => {
    const result = await run({
      "shop-auth": builtInIdpAuth("shop-auth", "shop-idp"),
      "admin-auth": { name: "admin-auth" },
    });

    expect(result.files.map((file) => path.basename(file.path))).toContain("_User.schema.ts");
  });

  const usersOf = (namespace: string) => ({
    namespace,
    tables: {
      User: {
        name: "User",
        fields: {
          email: { name: "email", config: { type: "string", required: true, unique: true } },
        },
      },
    },
    sourceInfo: new Map([
      ["User", { filePath: `/proj/app/${namespace}/user.ts`, exportName: "user" }],
    ]),
    pluginAttachments: new Map(),
  });
  const runWithTables = async (
    namespaces: string[],
    auths: Record<string, GeneratorAuthInput>,
  ): Promise<Record<string, string>> => {
    const plugin = seedPlugin({ distPath: "./seed" });
    const result = await assertDefined(
      plugin.onTailorDBReady,
      "onTailorDBReady missing",
    )({
      tailordb: namespaces.map(usersOf),
      auths,
      baseDir: "/proj/.tailor/generated/seed",
      configPath: "/proj/app/tailor.config.ts",
      pluginConfig: { distPath: "./seed" },
    } as unknown as Parameters<NonNullable<typeof plugin.onTailorDBReady>>[0]);
    return Object.fromEntries(result.files.map((file) => [path.basename(file.path), file.content]));
  };

  test("generates user files per IdP, each tied to its own Auth service's user table", async () => {
    const files = await runWithTables(["shop-db", "crm-db"], {
      "shop-auth": builtInIdpAuth("shop-auth", "shop-idp", "shop-db"),
      "crm-auth": builtInIdpAuth("crm-auth", "crm-idp", "crm-db"),
    });

    expect(Object.keys(files).toSorted()).toEqual([
      "crm-db.User.jsonl",
      "crm-db.User.schema.ts",
      "crm-idp._User.jsonl",
      "crm-idp._User.schema.ts",
      "shop-db.User.jsonl",
      "shop-db.User.schema.ts",
      "shop-idp._User.jsonl",
      "shop-idp._User.schema.ts",
    ]);
    expect(files["shop-idp._User.schema.ts"]).toContain('table: "shop-db.User"');
    expect(files["crm-idp._User.schema.ts"]).toContain('table: "crm-db.User"');
    expect(files["shop-db.User.schema.ts"]).toContain("shop-idp._User");
    expect(files["shop-db.User.schema.ts"]).not.toContain("crm-idp._User");
    expect(files["crm-db.User.schema.ts"]).toContain("crm-idp._User");
  });

  test("names the indexes of a table that several namespaces define after its namespace", async () => {
    const files = await runWithTables(["shop-db", "crm-db"], {});

    expect(files["shop-db.User.schema.ts"]).toContain("shop-db.user_email_unique_idx");
    expect(files["crm-db.User.schema.ts"]).toContain("crm-db.user_email_unique_idx");
  });

  test("lets a user of a shared IdP belong to any one of its user tables", async () => {
    const files = await runWithTables(["shop-db", "crm-db"], {
      "shop-auth": builtInIdpAuth("shop-auth", "corp-idp", "shop-db"),
      "crm-auth": builtInIdpAuth("crm-auth", "corp-idp", "crm-db"),
    });

    expect(files["_User.schema.ts"]).not.toContain("foreignKeys");
    expect(files["shop-db.User.schema.ts"]).toContain('"_User"');
    expect(files["crm-db.User.schema.ts"]).toContain('"_User"');
  });

  test("lets a row of a user table that several IdPs use belong to any one of them", async () => {
    const files = await runWithTables(["shop-db"], {
      "staff-auth": builtInIdpAuth("staff-auth", "staff-idp", "shop-db"),
      "buyer-auth": builtInIdpAuth("buyer-auth", "buyer-idp", "shop-db"),
    });

    expect(files["User.schema.ts"]).not.toContain("_User");
    expect(files["staff-idp._User.schema.ts"]).toContain('table: "User"');
    expect(files["buyer-idp._User.schema.ts"]).toContain('table: "User"');
  });
});
