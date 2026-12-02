import { describe, expect, test } from "vitest";
import { definePlugins } from "#/configure/config/index";
import { db } from "#/configure/services/tailordb/index";
import {
  unsafeAllowAllGqlPermission,
  unsafeAllowAllTypePermission,
} from "#/configure/services/tailordb/permission";
import { TailorDBTypeSchema } from "#/parser/service/tailordb/schema";
import { KyselyGeneratorID, kyselyTypePlugin } from "#/plugin/builtin/kysely-type/index";
import { getRawPluginTableName } from "#/plugin/guards";
import { PluginManager } from "#/plugin/manager";
import type { Plugin } from "#/plugin/types";

const orderType = () => db.table("Order", { name: db.string() });

describe("getRawPluginTableName", () => {
  test.each([
    [{ name: "AuditLog" }, "AuditLog"],
    [{ name: "" }, ""],
    [{ name: 1 }, undefined],
    [null, undefined],
    ["AuditLog", undefined],
  ])("reads a string name from %j", (table, expected) => {
    expect(getRawPluginTableName(table)).toBe(expected);
  });
});

describe("PluginManager", () => {
  test("getPluginConfig returns the config a registered plugin was created with", () => {
    const manager = new PluginManager(
      definePlugins(kyselyTypePlugin({ distPath: "./db.ts", temporal: true })),
    );

    expect(manager.getPluginConfig(KyselyGeneratorID)).toEqual({
      distPath: "./db.ts",
      temporal: true,
    });
  });

  test("getPluginConfig returns undefined for a plugin that is not registered", () => {
    expect(new PluginManager().getPluginConfig(KyselyGeneratorID)).toBeUndefined();
  });

  test("rejects two plugins that share an ID instead of keeping only the last", () => {
    const first: Plugin = { id: "dup", description: "first" };
    const second: Plugin = { id: "dup", description: "second" };

    expect(() => new PluginManager([first, second])).toThrow(/Duplicate plugin ID "dup"/);
  });

  test("collects namespace plugin-generated tables", async () => {
    const plugin: Plugin = {
      id: "namespace-plugin",
      description: "namespace generator",
      importPath: "@example/namespace",
      onTailorDBNamespaceLoaded: () => ({
        tables: {
          auditLog: db.table("AuditLog", {
            message: db.string(),
          }),
        },
      }),
    };

    const manager = new PluginManager([plugin]);
    await manager.processNamespacePlugins("main");

    const generatedTables = manager.getPluginGeneratedTables();
    expect(generatedTables).toHaveLength(1);
    expect(generatedTables[0]).toMatchObject({
      pluginId: "namespace-plugin",
      sourceTableName: "(namespace)",
      kind: "auditLog",
      table: {
        name: "AuditLog",
      },
    });
  });

  test("still runs a plugin written with the deprecated onNamespaceLoaded", async () => {
    const plugin: Plugin = {
      id: "legacy-namespace-plugin",
      description: "namespace generator",
      importPath: "@example/legacy-namespace",
      // oxlint-disable-next-line typescript/no-deprecated -- Plugins written before the rename keep working.
      onNamespaceLoaded: ({ namespace }) => ({
        tables: { auditLog: db.table(`AuditLog_${namespace}`, { message: db.string() }) },
      }),
    };

    const manager = new PluginManager([plugin]);
    await manager.processNamespacePlugins("main");

    expect(manager.getPluginGeneratedTables().map((info) => info.table.name)).toEqual([
      "AuditLog_main",
    ]);
  });

  test("calls a method-style namespace hook with the plugin as `this`", async () => {
    const plugin = {
      id: "method-plugin",
      description: "namespace generator",
      importPath: "@example/method",
      pluginConfig: { tableName: "Setting" },
      onTailorDBNamespaceLoaded() {
        return { tables: { setting: db.table(this.pluginConfig?.tableName ?? "Unset", {}) } };
      },
    } satisfies Plugin<unknown, { tableName: string }>;

    const manager = new PluginManager([plugin]);
    const [result] = await manager.processNamespacePlugins("main");

    expect(result?.result.success).toBe(true);
    expect(manager.getPluginGeneratedTables().map((info) => info.table.name)).toEqual(["Setting"]);
  });

  test("records a namespace plugin's table per namespace and its executor once", async () => {
    const plugin: Plugin = {
      id: "namespace-plugin",
      description: "namespace generator",
      importPath: "@example/namespace",
      onTailorDBNamespaceLoaded: () => ({
        tables: {
          auditLog: db.table("AuditLog", {
            message: db.string(),
          }),
        },
        executors: [
          {
            name: "audit-log",
            trigger: { kind: "incomingWebhook" },
            operation: { kind: "function", body: "return {}" },
          },
        ],
      }),
    };

    const manager = new PluginManager([plugin]);
    await manager.processNamespacePlugins("main");
    await manager.processNamespacePlugins("analytics");

    expect(manager.getPluginGeneratedTables().map((info) => info.namespace)).toEqual([
      "main",
      "analytics",
    ]);
    expect(manager.getPluginGeneratedExecutorsWithImportPath()).toHaveLength(1);
  });

  test("preserves every table metadata setting and plugin attachment when extending tables", () => {
    const manager = new PluginManager();
    const original = db
      .table(["Person", "People"], {
        name: db.string(),
        email: db.string(),
        note: db.string({ optional: true }),
      })
      .description("A person")
      .files({ avatar: "profile image" })
      .features({
        aggregation: true,
        bulkUpsert: true,
        gqlOperations: "query",
        publishEvents: true,
      })
      .permission(unsafeAllowAllTypePermission)
      .gqlPermission(unsafeAllowAllGqlPermission)
      .indexes({ name: "person_name_email", fields: ["name", "email"], unique: true })
      .hooks({ create: () => ({ note: "created" }) })
      .validate(({ newRecord }, issues) => {
        if (newRecord.name === "") {
          issues("name", "name is required");
        }
      })
      .replication(
        { targets: ["analytics"], excludeFields: ["email"] },
        { targets: ["lake"], includeFields: ["name"] },
      );
    // "test-plugin" has no PluginConfigs entry, which .plugin() now rejects at
    // the type level; the runtime call is still valid for this test's purpose.
    // @ts-expect-error "test-plugin" is not a registered plugin id
    original.plugin({ "test-plugin": { enabled: true } });

    const extended = manager.extendTable({
      originalTable: original,
      extendFields: { age: db.int() },
      pluginId: "extender",
    });

    expect(Object.keys(original.metadata).toSorted()).toEqual(
      TailorDBTypeSchema.shape.metadata.keyof().options.toSorted(),
    );
    expect(extended.metadata).toEqual(original.metadata);
    expect(extended.plugins).toEqual([{ pluginId: "test-plugin", config: { enabled: true } }]);
  });

  test("rejects an extended field name that collides with an existing .files() key", () => {
    const manager = new PluginManager();
    const original = db.table("Order", { name: db.string() }).files({ status: "receipt" });

    expect(() =>
      manager.extendTable({
        originalTable: original,
        extendFields: { status: db.string() },
        pluginId: "extender",
      }),
    ).toThrow("attempted to add fields that collide with file keys already declared via .files()");
  });

  test("requires per-table config when tableConfigRequired is true", async () => {
    const plugin: Plugin = {
      id: "requires-config",
      description: "requires per-table config",
      importPath: "@example/require-config",
      tableConfigRequired: true,
      onTableLoaded: () => ({}),
    };

    const manager = new PluginManager([plugin]);
    const result = await manager.processAttachment({
      table: orderType(),
      tableConfig: undefined,
      namespace: "main",
      pluginId: "requires-config",
    });

    expect(result.success).toBe(false);
    if (result.success) {
      throw new Error("Expected plugin attachment to fail");
    }
    expect(result.error).toContain("requires tableConfig");
  });

  test("processes table attachment without configSchema (arbitrary config)", async () => {
    const plugin: Plugin = {
      id: "schema-less-plugin",
      description: "plugin without configSchema",
      importPath: "@example/schema-less",
      onTableLoaded: (_context: Parameters<NonNullable<Plugin["onTableLoaded"]>>[0]) => ({
        tables: {
          derived: db.table("Derived", {
            sourceId: db.uuid(),
            customValue: db.string(),
          }),
        },
      }),
    };

    const manager = new PluginManager([plugin]);
    const result = await manager.processAttachment({
      table: orderType(),
      tableConfig: { anyArbitraryValue: 42, nested: { deep: true } },
      namespace: "main",
      pluginId: "schema-less-plugin",
    });

    expect(result.success).toBe(true);
    if (!result.success) {
      throw new Error("Expected plugin attachment to succeed");
    }
    expect(result.output.tables).toBeDefined();
    expect(result.output.tables?.["derived"]!.name).toBe("Derived");
  });
});
