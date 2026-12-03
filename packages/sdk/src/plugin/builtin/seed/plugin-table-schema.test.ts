import * as fs from "node:fs";
import * as os from "node:os";
import { pathToFileURL } from "node:url";
import * as path from "pathe";
import ts from "typescript";
import { aroundEach, beforeEach, describe, expect, test } from "vitest";
import { _clearCacheForTesting } from "#/plugin/get-generated-table";
import { typeCheckDiagnostics } from "#/utils/test-helpers/type-check";
import {
  generateLinesDbSchemaFile,
  generateLinesDbSchemaFileWithPluginAPI,
} from "./lines-db-processor";
import { SEED_SCHEMA_MODULE } from "./schema-module";
import type { LinesDbMetadata } from "./types";
import type { StandardSchemaV1 } from "@standard-schema/spec";

const SDK_ROOT = path.join(import.meta.dirname, "..", "..", "..", "..");

// The seed plugin depends on the SDK, so the SDK cannot depend on it back: the schema file takes
// defineSchema from lines-db, which the plugin entry re-exports.
const linesDbUrl = import.meta.resolve("lines-db");

type Validate = StandardSchemaV1["~standard"]["validate"];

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

function writeSchema(tableName: string, source: string): string {
  const schemaPath = path.join(tempDir, "seed", "data", `${tableName}.schema.ts`);
  fs.writeFileSync(schemaPath, source);
  return schemaPath;
}

async function loadSchema(tableName: string, source: string): Promise<Validate> {
  const schemaPath = writeSchema(tableName, source.replace(SEED_SCHEMA_MODULE, linesDbUrl));
  const { schema } = (await import(pathToFileURL(schemaPath).href)) as {
    schema: StandardSchemaV1;
  };
  return (row) => schema["~standard"].validate(row);
}

const auditLogSource = {
  exportName: "AuditLog",
  pluginId: "@test/audit-log",
  pluginImportPath: "@test/audit-log",
  originalFilePath: "",
  originalExportName: "",
  generatedTableKind: "auditLog",
};
const auditLog: LinesDbMetadata = {
  tableName: "AuditLog",
  exportName: "AuditLog",
  importPath: "",
  optionalFields: ["id", "note"],
  omitFields: ["seq"],
  foreignKeys: [],
  indexes: [],
  rowType: "{\n  id?: string;\n  action: string;\n  note?: string;\n}",
  pluginSource: auditLogSource,
};

// Generates the seed schema file for a table a plugin extends, the way
// `tailor generate` does, and validates rows through it.
describe("seed schema of a plugin-extended table", () => {
  let validate: Validate;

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
    validate = await loadSchema(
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
  let validate: Validate;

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
        auditLog: db.table("AuditLog", {
          action: db.string(),
          note: db.string().hooks({ create: ({ input }) => input }),
          seq: db.int().serial({ start: 1 }),
        }),
      },
    };
  },
}];
export default { db: { main: { files: [] } } };
`,
    );
    validate = await loadSchema(
      "AuditLog",
      generateLinesDbSchemaFileWithPluginAPI(auditLog, {
        configImportPath: "../../tailor.config.mjs",
        namespace: "main",
      }),
    );
  });

  test("accepts a row without the id, a field a create hook fills, and the serial field", async () => {
    expect(await validate({ action: "created" })).toHaveProperty("value");
  });

  test("reports an id that is not a UUID", async () => {
    expect(await validate({ id: "not-a-uuid", action: "created" })).toMatchObject({
      issues: [{ path: ["id"] }],
    });
  });

  test("reports a required field the row omits", async () => {
    expect(await validate({})).toMatchObject({ issues: [{ path: ["action"] }] });
  });
});

function diagnosticsOf(schemaSource: string): string[] {
  fs.writeFileSync(
    path.join(tempDir, "tailordb", "user.ts"),
    `import { db } from "@tailor-platform/sdk";\nexport const user = db.table("User", { name: db.string() });\n`,
  );
  const schemaPath = writeSchema("AuditLog", schemaSource);

  return typeCheckDiagnostics([schemaPath], {
    types: ["node"],
    typeRoots: [path.join(SDK_ROOT, "node_modules", "@types")],
    paths: {
      "@tailor-platform/sdk": [path.join(SDK_ROOT, "src", "configure", "index.ts")],
      "@tailor-platform/sdk/plugin": [path.join(SDK_ROOT, "src", "plugin", "index.ts")],
      "@tailor-platform/sdk/test": [path.join(SDK_ROOT, "src", "utils", "test", "index.ts")],
      [SEED_SCHEMA_MODULE]: [
        path.join(SDK_ROOT, "node_modules", "lines-db", "dist", "index.d.mts"),
      ],
    },
  })
    .filter((diagnostic) => diagnostic.file?.fileName.startsWith(tempDir))
    .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, " "));
}

// Each case compiles the generated module through the TypeScript API, which takes seconds under load.
describe("types of the seed schema of a plugin-generated table", { timeout: 60_000 }, () => {
  test.each<[string, LinesDbMetadata, string | undefined]>([
    ["a namespace plugin", auditLog, undefined],
    [
      "a table-attached plugin",
      {
        ...auditLog,
        pluginSource: {
          ...auditLogSource,
          originalExportName: "user",
          generatedTableKind: "archive",
        },
      },
      "../../tailordb/user",
    ],
  ])("type-check for a table %s generates", (_name, metadata, originalImportPath) => {
    const source = generateLinesDbSchemaFileWithPluginAPI(metadata, {
      configImportPath: "../../tailor.config.ts",
      originalImportPath,
      namespace: "main",
    });

    expect(diagnosticsOf(source)).toEqual([]);
  });
});
