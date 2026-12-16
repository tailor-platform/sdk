import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { afterEach, describe, expect, test, vi } from "vitest";
import { logger } from "#/cli/ui/logger";
import { generatePluginTableFiles } from "./plugin-table-generator";

describe("generatePluginTableFiles", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("labels generated files as TailorDB table files in verbose output", () => {
    using tmp = tempDir("plugin-table-generator-");
    const outputDir = tmp.dir;
    const log = vi.spyOn(logger, "debug").mockImplementation(() => {});

    generatePluginTableFiles(
      [
        {
          pluginId: "audit-plugin",
          pluginImportPath: "@example/audit-plugin",
          sourceTableName: "Order",
          kind: "auditLog",
          table: { name: "AuditLog", fields: {} },
          namespace: "main",
        },
      ],
      outputDir,
    );

    expect(log).toHaveBeenCalledWith(expect.stringContaining("Plugin Table File:"));
  });

  function generatedTable(namespace: string) {
    return {
      pluginId: "audit-plugin",
      pluginImportPath: "@example/audit-plugin",
      sourceTableName: "Customer",
      kind: "auditLog",
      table: { name: "CustomerAudit", fields: {} },
      namespace,
    };
  }

  test("writes a table that several namespaces generate once per namespace", () => {
    using tmp = tempDir("plugin-table-generator-");
    const outputDir = tmp.dir;
    vi.spyOn(logger, "log").mockImplementation(() => {});

    const result = generatePluginTableFiles(
      [generatedTable("shop-db"), generatedTable("crm-db")],
      outputDir,
    );

    expect(result.generatedFiles).toEqual([
      path.join(outputDir, "audit-plugin", "types", "shop-db", "customer-audit.ts"),
      path.join(outputDir, "audit-plugin", "types", "crm-db", "customer-audit.ts"),
    ]);
    expect(result.tableFilePaths.get("crm-db")?.get("CustomerAudit")).toBe(
      path.join("audit-plugin", "types", "crm-db", "customer-audit.ts"),
    );
  });

  test("rejects a table that one namespace generates twice", () => {
    using tmp = tempDir("plugin-table-generator-");
    const outputDir = tmp.dir;
    vi.spyOn(logger, "log").mockImplementation(() => {});

    expect(() =>
      generatePluginTableFiles([generatedTable("shop-db"), generatedTable("shop-db")], outputDir),
    ).toThrow(expect.objectContaining({ code: "PLUGIN_TABLE_NAME_DUPLICATE" }));
  });
});
