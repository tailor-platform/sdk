import * as fs from "node:fs";
import * as os from "node:os";
import { pathToFileURL } from "node:url";
import * as path from "pathe";
import { aroundEach, beforeEach, describe, expect, test } from "vitest";
import { _clearCacheForTesting } from "#/plugin/get-generated-table";
import {
  generateLinesDbSchemaFile,
  generateLinesDbSchemaFileWithPluginAPI,
} from "./lines-db-processor";
import { SEED_SCHEMA_MODULE } from "./schema-module";
import type { StandardSchemaV1 } from "@standard-schema/spec";

// The seed plugin depends on the SDK, so the SDK cannot depend on it back: the schema file takes
// defineSchema from lines-db, which the plugin entry re-exports.
const linesDbUrl = import.meta.resolve("lines-db");

let tempDir: string;

aroundEach(async (runTest) => {
  _clearCacheForTesting();
  // Real path, so the schema file and the config resolve the table to one module.
  tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tailor-test-")));
  fs.mkdirSync(path.join(tempDir, "tailordb"));
  fs.mkdirSync(path.join(tempDir, "seed", "data"), { recursive: true });
  await runTest();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

async function loadSchema(tableName: string, source: string): Promise<StandardSchemaV1> {
  const schemaPath = path.join(tempDir, "seed", "data", `${tableName}.schema.ts`);
  fs.writeFileSync(schemaPath, source.replace(SEED_SCHEMA_MODULE, linesDbUrl));
  const loaded = (await import(pathToFileURL(schemaPath).href)) as { schema: StandardSchemaV1 };
  return loaded.schema;
}

// Generates the seed schema file for a table a plugin extends, the way
// `tailor generate` does, and validates rows through it.
describe("seed schema of a plugin-extended table", () => {
  let schema: StandardSchemaV1;

  beforeEach(async () => {
    fs.writeFileSync(
      path.join(tempDir, "tailordb", "order.mjs"),
      `import { db } from "@tailor-platform/sdk";
export const order = db
  .table("Order", { name: db.string(), note: db.string({ optional: true }) })
  .hooks({ create: ({ input }) => ({ note: input.note ?? "from hook" }) });
order.plugin({ "@test/lifecycle": {} });
`,
    );
    fs.writeFileSync(
      path.join(tempDir, "tailor.config.mjs"),
      `import { db } from "@tailor-platform/sdk";
export const plugins = [{
  id: "@test/lifecycle",
  description: "test",
  importPath: "@test/lifecycle",
  onTableLoaded() {
    return { extends: { fields: { rank: db.int(), archivedAt: db.datetime({ optional: true }) } } };
  },
}];
export default {
  db: { main: { files: [${JSON.stringify(path.join(tempDir, "tailordb", "order.mjs"))}] } },
};
`,
    );
    schema = await loadSchema(
      "Order",
      generateLinesDbSchemaFile(
        {
          tableName: "Order",
          exportName: "order",
          importPath: path.join(tempDir, "tailordb", "order.mjs"),
          optionalFields: ["id"],
          omitFields: [],
          foreignKeys: [],
          indexes: [],
        },
        { typeImportPath: "../../tailordb/order.mjs", configImportPath: "../../tailor.config.mjs" },
      ),
    );
  });

  const validate = (row: unknown) => schema["~standard"].validate(row);

  test("accepts a row that gives the plugin-added field a value of its type", async () => {
    const result = await validate({ name: "a", rank: 1 });
    expect(result).toMatchObject({ value: { name: "a", rank: 1, note: "from hook" } });
  });

  test("reports a plugin-added field carrying a value of the wrong type", async () => {
    const result = await validate({ name: "a", rank: "first" });
    expect(result).toMatchObject({ issues: [{ path: ["rank"] }] });
  });

  test("reports a required plugin-added field the row omits", async () => {
    const result = await validate({ name: "a" });
    expect(result).toMatchObject({ issues: [{ path: ["rank"] }] });
  });

  test("still reports a field neither the table nor its plugins declare", async () => {
    const result = await validate({ name: "a", rank: 1, legacyCode: "X" });
    expect(result).toMatchObject({
      issues: [{ message: expect.stringContaining("not declared"), path: ["legacyCode"] }],
    });
  });
});

// Generates the seed schema file for a table a namespace plugin generates, the way
// `tailor generate` does, and validates rows through it.
describe("seed schema of a table a namespace plugin generates", () => {
  let schema: StandardSchemaV1;

  beforeEach(async () => {
    fs.writeFileSync(
      path.join(tempDir, "tailor.config.mjs"),
      `import { db } from "@tailor-platform/sdk";
export const plugins = [{
  id: "@test/audit-log",
  description: "test",
  importPath: "@test/audit-log",
  onTailorDBNamespaceLoaded() {
    return {
      tables: {
        auditLog: db.table("AuditLog", { action: db.string(), seq: db.int().serial({ start: 1 }) }),
      },
    };
  },
}];
export default { db: { main: { files: [] } } };
`,
    );
    schema = await loadSchema(
      "AuditLog",
      generateLinesDbSchemaFileWithPluginAPI(
        {
          tableName: "AuditLog",
          exportName: "AuditLog",
          importPath: "",
          optionalFields: ["id"],
          omitFields: ["seq"],
          foreignKeys: [],
          indexes: [],
          rowType: "{\n  id?: string;\n  action: string;\n}",
          pluginSource: {
            exportName: "AuditLog",
            pluginId: "@test/audit-log",
            pluginImportPath: "@test/audit-log",
            originalFilePath: "",
            originalExportName: "",
            generatedTableKind: "auditLog",
          },
        },
        { configImportPath: "../../tailor.config.mjs", namespace: "main" },
      ),
    );
  });

  const validate = (row: unknown) => schema["~standard"].validate(row);

  test("accepts a row without the id and the serial field", async () => {
    expect(await validate({ action: "created" })).toHaveProperty("value");
  });

  test("reports a required field the row omits", async () => {
    expect(await validate({})).toMatchObject({ issues: [{ path: ["action"] }] });
  });
});
