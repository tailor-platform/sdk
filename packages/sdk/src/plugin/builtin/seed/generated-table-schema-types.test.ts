import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, test } from "vitest";
import { tempDir } from "#/cli/shared/test-helpers/temp-dir";
import { typeCheckDiagnostics } from "#/utils/test-helpers/type-check";
import { generateLinesDbSchemaFileWithPluginAPI } from "./lines-db-processor";
import { SEED_SCHEMA_MODULE } from "./schema-module";
import type { LinesDbMetadata } from "./types";

const SDK_ROOT = join(import.meta.dirname, "..", "..", "..", "..");

const pluginSource = {
  exportName: "AuditLog",
  pluginId: "@example/audit-log",
  pluginImportPath: "@example/audit-log",
  originalFilePath: "",
  originalExportName: "",
  generatedTableKind: "auditLog",
};
const metadata: LinesDbMetadata = {
  tableName: "AuditLog",
  exportName: "AuditLog",
  importPath: "",
  optionalFields: ["id"],
  omitFields: [],
  foreignKeys: [],
  indexes: [],
  rowType: "{\n  id?: string;\n  action: string;\n}",
  pluginSource,
};

function diagnosticsOf(schemaSource: string): string[] {
  using project = tempDir("tailor-generated-table-schema-");
  const { dir } = project;
  mkdirSync(join(dir, "tailordb"));
  writeFileSync(
    join(dir, "tailordb", "user.ts"),
    `import { db } from "@tailor-platform/sdk";\nexport const user = db.table("User", { name: db.string() });\n`,
  );
  mkdirSync(join(dir, "seed", "data"), { recursive: true });
  const schemaPath = join(dir, "seed", "data", "AuditLog.schema.ts");
  writeFileSync(schemaPath, schemaSource);

  return typeCheckDiagnostics([schemaPath], {
    types: ["node"],
    typeRoots: [join(SDK_ROOT, "node_modules", "@types")],
    paths: {
      "@tailor-platform/sdk": [join(SDK_ROOT, "src", "configure", "index.ts")],
      "@tailor-platform/sdk/plugin": [join(SDK_ROOT, "src", "plugin", "index.ts")],
      "@tailor-platform/sdk/test": [join(SDK_ROOT, "src", "utils", "test", "index.ts")],
      [SEED_SCHEMA_MODULE]: [join(SDK_ROOT, "node_modules", "lines-db", "dist", "index.d.mts")],
    },
  })
    .filter((diagnostic) => diagnostic.file?.fileName.startsWith(dir))
    .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, " "));
}

// Each case compiles the generated module through the TypeScript API, which takes seconds under load.
describe("the seed schema of a plugin-generated table", { timeout: 60_000 }, () => {
  test("type-checks for a table a namespace plugin generates", () => {
    const source = generateLinesDbSchemaFileWithPluginAPI(metadata, {
      configImportPath: "../../tailor.config.ts",
    });

    expect(diagnosticsOf(source)).toEqual([]);
  });

  test("type-checks for a table a table-attached plugin generates", () => {
    const source = generateLinesDbSchemaFileWithPluginAPI(
      {
        ...metadata,
        pluginSource: {
          ...pluginSource,
          originalExportName: "user",
          generatedTableKind: "changeset",
        },
      },
      { configImportPath: "../../tailor.config.ts", originalImportPath: "../../tailordb/user" },
    );

    expect(diagnosticsOf(source)).toEqual([]);
  });
});
