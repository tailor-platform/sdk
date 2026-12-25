import * as fs from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { isCallExpression, isIdentifier } from "typescript/ast/is";
import { API } from "typescript/sync";
import { describe, expect, test, aroundEach } from "vitest";
import {
  DECIMAL_MIGRATION_FILE_VERSION,
  SCHEMA_SNAPSHOT_VERSION,
} from "#/cli/tailordb/migrate/diff-calculator";
import {
  analyzeMigrationScriptSource,
  countUnresolvedTodos,
} from "#/cli/tailordb/migrate/script-form";
import {
  SCHEMA_FILE_NAME,
  DIFF_FILE_NAME,
  MIGRATE_FILE_NAME,
  MIGRATE_PGLITE_TEST_FILE_NAME,
  MIGRATE_TEST_FILE_NAME,
  DB_TYPES_FILE_NAME,
  DB_PGLITE_SCHEMA_FILE_NAME,
  compareSnapshots,
  getMigrationDirPath,
  normalizeSchemaSnapshot,
  type SchemaSnapshot,
} from "#/cli/tailordb/migrate/snapshot";
import { createMockMigrationDiff } from "#/cli/tailordb/migrate/test-helpers/migration-diff";
import { runMigrationSteps } from "#/vitest/migration-steps";
import { createKyselyPGlite } from "#/vitest/pglite-kysely";
import {
  generateSchemaFile,
  generateDataOnlyMigrationFiles,
  generateDiffFiles,
  generateMigrationPgliteTestScript,
  generateMigrationScript,
  generateMigrationTestScript,
} from "./template-generator";
import { getTypeScriptDiagnostics } from "./test-helpers/typescript-diagnostics";
import { importTypeScriptFile } from "./test-helpers/typescript-module";
import type { DiffChange, FieldRenamedChange } from "#/cli/tailordb/migrate/diff-calculator";
import type { ExpandContractPlan } from "#/cli/tailordb/migrate/expand-contract";
import type {
  SnapshotFieldConfig,
  SnapshotIndexConfig,
} from "#/cli/tailordb/migrate/snapshot-types";
import type { CallExpression, Node } from "typescript/ast";

type FieldRename = Omit<FieldRenamedChange, "kind">;

function replaceTodoCalls(source: string, replacement: string): string {
  using api = new API();
  using retained = api.createSourceFile("migrate.ts", source);
  const ast = retained.sourceFile;
  const calls: CallExpression[] = [];
  const visit = (node: Node) => {
    if (
      isCallExpression(node) &&
      isIdentifier(node.expression) &&
      node.expression.text === "TODO"
    ) {
      calls.push(node);
    }
    node.forEachChild(visit);
  };
  visit(ast);
  return calls
    .reduceRight(
      (edited, call) => edited.slice(0, call.getStart(ast)) + replacement + edited.slice(call.end),
      source,
    )
    .replace(
      'import { TODO, type MigrationSteps, type Transaction } from "./db";',
      'import type { MigrationSteps, Transaction } from "./db";',
    );
}

describe("template-generator", () => {
  let tmpDir: string;

  aroundEach(async (runTest) => {
    using tmp = tempDir("migration-test-");
    tmpDir = tmp.dir;
    await runTest();
  });

  function createTestSnapshot(
    tables: SchemaSnapshot["tables"] = {},
    namespace = "tailordb",
  ): SchemaSnapshot {
    return {
      version: SCHEMA_SNAPSHOT_VERSION,
      namespace,
      createdAt: new Date().toISOString(),
      tables,
    };
  }

  async function generateRenameFiles(rename: FieldRename) {
    const previousSnapshot = createTestSnapshot({
      [rename.tableName]: {
        name: rename.tableName,
        pluralForm: `${rename.tableName}s`,
        fields: { [rename.previousFieldName]: rename.before },
      },
    });
    const diff = createMockMigrationDiff({
      changes: [{ kind: "field_renamed", ...rename }],
      requiresMigrationScript: true,
    });
    const result = await generateDiffFiles(diff, tmpDir, 1, previousSnapshot);
    return { result, script: await fs.readFile(result.migrateFilePath!, "utf-8") };
  }

  async function writeExistingMigrateFile(migrationNumber: number) {
    const migrationDir = getMigrationDirPath(tmpDir, migrationNumber);
    await fs.mkdir(migrationDir, { recursive: true });
    await fs.writeFile(
      path.join(migrationDir, MIGRATE_FILE_NAME),
      "export async function main() {}",
    );
  }

  describe("generateSchemaFile", () => {
    test("should generate initial schema snapshot file in directory structure", async () => {
      const snapshot = createTestSnapshot({
        User: {
          name: "User",
          pluralForm: "Users",
          fields: {
            name: { type: "string", required: true },
            email: { type: "string", required: false },
          },
        },
      });

      const result = await generateSchemaFile(snapshot, tmpDir, 0);

      expect(result.migrationNumber).toBe(0);
      expect(result.filePath).toBe(path.join(tmpDir, "0000", SCHEMA_FILE_NAME));

      const content = await fs.readFile(result.filePath, "utf-8");
      const parsed = JSON.parse(content);
      expect(parsed.version).toBe(SCHEMA_SNAPSHOT_VERSION);
      expect(parsed.namespace).toBe("tailordb");
      expect(parsed.tables.User.name).toBe("User");
    });

    test("should create nested directories if they do not exist", async () => {
      const nestedDir = path.join(tmpDir, "nested", "migrations");
      const snapshot = createTestSnapshot();

      const result = await generateSchemaFile(snapshot, nestedDir, 0);

      expect(result.filePath).toContain(nestedDir);
      const exists = await fs
        .access(result.filePath)
        .then(() => true)
        .catch(() => false);
      expect(exists).toBe(true);
    });

    test.each([
      [0, "0000"],
      [1, "0001"],
      [10, "0010"],
      [100, "0100"],
    ])("should use correct directory structure for migration %i", async (migrationNumber, dir) => {
      const snapshot = createTestSnapshot();

      const result = await generateSchemaFile(snapshot, tmpDir, migrationNumber);

      expect(result.filePath).toBe(path.join(tmpDir, dir, SCHEMA_FILE_NAME));
    });

    test("should throw error if schema file already exists", async () => {
      const snapshot = createTestSnapshot();

      await generateSchemaFile(snapshot, tmpDir, 0);

      await expect(generateSchemaFile(snapshot, tmpDir, 0)).rejects.toThrow(
        /Migration file already exists/,
      );
    });
  });

  describe("generateDataOnlyMigrationFiles", () => {
    test("records temporal: true in diff.json when db.ts is generated with Temporal types", async () => {
      const result = await generateDataOnlyMigrationFiles({
        diff: createMockMigrationDiff({ requiresMigrationScript: true }),
        migrationsDir: tmpDir,
        migrationNumber: 1,
        snapshot: createTestSnapshot({
          User: {
            name: "User",
            pluralForm: "Users",
            fields: { joinedOn: { type: "date", required: true } },
          },
        }),
        modes: { temporal: true },
      });

      const parsed = JSON.parse(await fs.readFile(result.diffFilePath, "utf-8"));
      expect(parsed.temporal).toBe(true);
      expect(await fs.readFile(result.dbTypesFilePath, "utf-8")).toContain(
        "joinedOn: TemporalDate;",
      );
    });

    test("records decimal: true in diff.json and writes it as a format version older SDKs refuse", async () => {
      const result = await generateDataOnlyMigrationFiles({
        diff: createMockMigrationDiff({ requiresMigrationScript: true }),
        migrationsDir: tmpDir,
        migrationNumber: 1,
        snapshot: createTestSnapshot({
          Item: {
            name: "Item",
            pluralForm: "Items",
            fields: { price: { type: "decimal", required: true } },
          },
        }),
        modes: { decimal: true },
      });

      const parsed = JSON.parse(await fs.readFile(result.diffFilePath, "utf-8"));
      expect(parsed.decimal).toBe(true);
      expect(parsed.version).toBe(DECIMAL_MIGRATION_FILE_VERSION);
      expect(await fs.readFile(result.dbTypesFilePath, "utf-8")).toContain("price: DecimalValue;");
    });

    test("keeps the baseline format version and records no decimal when decimal is off", async () => {
      const result = await generateDataOnlyMigrationFiles({
        diff: createMockMigrationDiff({ requiresMigrationScript: true }),
        migrationsDir: tmpDir,
        migrationNumber: 1,
        snapshot: createTestSnapshot({
          Item: {
            name: "Item",
            pluralForm: "Items",
            fields: { price: { type: "decimal", required: true } },
          },
        }),
      });

      const parsed = JSON.parse(await fs.readFile(result.diffFilePath, "utf-8"));
      expect(parsed).not.toHaveProperty("decimal");
      expect(parsed.version).toBe(SCHEMA_SNAPSHOT_VERSION);
      expect(await fs.readFile(result.dbTypesFilePath, "utf-8")).toContain("price: string;");
    });

    test("records the date default in diff.json so the script keeps running with it", async () => {
      const result = await generateDataOnlyMigrationFiles({
        diff: createMockMigrationDiff({ requiresMigrationScript: true }),
        migrationsDir: tmpDir,
        migrationNumber: 1,
        snapshot: createTestSnapshot({
          User: {
            name: "User",
            pluralForm: "Users",
            fields: { name: { type: "string", required: true } },
          },
        }),
        modes: { dateDefault: "temporal" },
      });

      const parsed = JSON.parse(await fs.readFile(result.diffFilePath, "utf-8"));
      expect(parsed.dateRepresentation).toBe("temporal");
    });
  });

  describe("generated migrate.ts header", () => {
    const snapshot = createTestSnapshot({
      User: {
        name: "User",
        pluralForm: "Users",
        fields: { name: { type: "string", required: true } },
      },
    });

    test.each([
      {
        name: "a schema migration",
        generate: async () =>
          (
            await generateDiffFiles(
              createMockMigrationDiff({
                changes: [
                  {
                    kind: "field_added",
                    tableName: "User",
                    fieldName: "email",
                    after: { type: "string", required: true },
                  },
                ],
                hasBreakingChanges: true,
                breakingChanges: [
                  { tableName: "User", fieldName: "email", reason: "Required field added" },
                ],
                requiresMigrationScript: true,
              }),
              tmpDir,
              1,
              snapshot,
            )
          ).migrateFilePath,
      },
      {
        name: "a data-only migration",
        generate: async () =>
          (
            await generateDataOnlyMigrationFiles({
              diff: createMockMigrationDiff({ requiresMigrationScript: true }),
              migrationsDir: tmpDir,
              migrationNumber: 1,
              snapshot,
            })
          ).migrateFilePath,
      },
    ])("scaffolds $name as steps and explains when it runs like main", async ({ generate }) => {
      const migrateFilePath = await generate();
      expect(migrateFilePath).toBeDefined();
      const script = await fs.readFile(migrateFilePath!, "utf-8");

      expect(script).toContain("export const steps = {");
      expect(script).not.toContain("export async function main");
      expect(script).toContain("A script with one step runs like `main`");
      expect(script).toContain('"Splitting a migration into steps"');
    });
  });

  describe("steps script form", () => {
    const snapshot = createTestSnapshot({
      User: {
        name: "User",
        pluralForm: "Users",
        fields: { name: { type: "string", required: true } },
      },
    });
    const breakingDiff = createMockMigrationDiff({
      changes: [
        {
          kind: "field_added",
          tableName: "User",
          fieldName: "email",
          after: { type: "string", required: true },
        },
      ],
      hasBreakingChanges: true,
      breakingChanges: [{ tableName: "User", fieldName: "email", reason: "Required field added" }],
      requiresMigrationScript: true,
    });

    const addedRequired = (tableName: string, fieldName: string) =>
      ({
        kind: "field_added",
        tableName,
        fieldName,
        after: { type: "string", required: true },
      }) as const;
    const stepsDiff = (...changes: DiffChange[]) =>
      createMockMigrationDiff({
        changes,
        hasBreakingChanges: true,
        requiresMigrationScript: true,
      });
    const order = (script: string) => {
      const form = analyzeMigrationScriptSource(script, "migrate.ts");
      return form.kind === "steps" ? form.order : [];
    };

    test("generates a script that deploy reads as a step for the added required field", () => {
      const script = generateMigrationScript(breakingDiff);

      expect(analyzeMigrationScriptSource(script, "migrate.ts")).toEqual({
        kind: "steps",
        order: ["populateUserEmail"],
      });
      expect(script).not.toContain("export async function main");
    });

    test("splits added required fields into one step each", () => {
      const script = generateMigrationScript(
        stepsDiff(addedRequired("User", "email"), addedRequired("User", "phone")),
      );

      expect(order(script)).toEqual(["populateUserEmail", "populateUserPhone"]);
      expect(script).toContain("async function populateUserPhone(trx: Transaction)");
      expect(script).not.toContain("dependsOn:");
    });

    const renamedField = (tableName: string, previousFieldName: string, fieldName: string) =>
      ({
        kind: "field_renamed",
        tableName,
        fieldName,
        previousFieldName,
        before: { type: "string", required: false },
        after: { type: "string", required: false },
      }) as const;
    const renamedTable = (previousTableName: string, tableName: string) =>
      ({
        kind: "table_renamed",
        tableName,
        previousTableName,
        before: {
          name: previousTableName,
          pluralForm: `${previousTableName}s`,
          fields: { email: { type: "string", required: false } },
        },
        after: {
          name: tableName,
          pluralForm: `${tableName}s`,
          fields: { email: { type: "string", required: false } },
        },
      }) as const;

    test("gives each change its own step, with no ordering between independent changes", () => {
      const script = generateMigrationScript(
        stepsDiff(renamedField("User", "fullName", "displayName"), addedRequired("User", "email")),
      );

      expect(order(script)).toEqual(["renameUserDisplayName", "populateUserEmail"]);
      expect(script).not.toContain("dependsOn:");
    });

    test("orders the changes on a renamed table after the copy of its rows", () => {
      const script = generateMigrationScript(
        stepsDiff(renamedTable("User", "Person"), addedRequired("Person", "phone")),
      );

      expect(order(script)).toEqual(["copyUserToPerson", "populatePersonPhone"]);
      expect(script).toContain('populatePersonPhone: { dependsOn: ["copyUserToPerson"]');
    });

    test("copies only the rows of a renamed table whose ids the new table does not have yet", () => {
      const diff = stepsDiff(renamedTable("User", "Person"));
      const stepsScript = generateMigrationScript(diff);

      expect(stepsScript).toContain('.selectFrom("Person")');
      expect(stepsScript).toContain('.where("id", "in", rows.map((row) => row.id))');
      expect(stepsScript).toContain("rows.filter((row) => !copiedIds.has(row.id))");
      expect(stepsScript).not.toContain('"not in"');
    });

    test("fills a required field through a TODO call that the script imports from db.ts", () => {
      const script = generateMigrationScript(stepsDiff(addedRequired("User", "email")));

      expect(script).toContain(
        'import { TODO, type MigrationSteps, type Transaction } from "./db";',
      );
      expect(script).toContain('email: TODO("');
      expect(script).not.toContain("// TODO");
      expect(countUnresolvedTodos(script, "migrate.ts")).toBe(1);
    });

    test("imports only the types when the script has nothing left to decide", () => {
      const script = generateMigrationScript(stepsDiff(renamedTable("User", "Person")));

      expect(script).toContain('import type { MigrationSteps, Transaction } from "./db";');
      expect(countUnresolvedTodos(script, "migrate.ts")).toBe(0);
    });

    describe("copies of renamed tables that reference each other", () => {
      const child = {
        kind: "table_renamed",
        tableName: "Purchase",
        previousTableName: "Order",
        before: {
          name: "Order",
          pluralForm: "Orders",
          fields: { customerId: { type: "uuid", required: false, foreignKeyType: "Customer" } },
        },
        after: {
          name: "Purchase",
          pluralForm: "Purchases",
          fields: { customerId: { type: "uuid", required: false, foreignKeyType: "Client" } },
        },
      } as const;
      const parent = renamedTable("Customer", "Client");

      test("copies the parent first even when the child is listed first", () => {
        const script = generateMigrationScript(stepsDiff(child, parent));

        expect(order(script)).toEqual(["copyCustomerToClient", "copyOrderToPurchase"]);
        expect(script).toContain('copyOrderToPurchase: { dependsOn: ["copyCustomerToClient"]');
      });

      test("copies the parent first when the child points at it from inside a nested field", () => {
        const nestedChild = {
          ...child,
          after: {
            ...child.after,
            fields: {
              info: {
                type: "nested",
                required: false,
                fields: { customerId: { type: "uuid", required: false, foreignKeyType: "Client" } },
              },
            },
          },
        } as const;

        const script = generateMigrationScript(stepsDiff(nestedChild, parent));

        expect(order(script)).toEqual(["copyCustomerToClient", "copyOrderToPurchase"]);
      });

      test("keeps the listed order when the parent is already first", () => {
        const script = generateMigrationScript(stepsDiff(parent, child));

        expect(order(script)).toEqual(["copyCustomerToClient", "copyOrderToPurchase"]);
        expect(script).toContain('copyOrderToPurchase: { dependsOn: ["copyCustomerToClient"]');
        expect(countUnresolvedTodos(script, "migrate.ts")).toBe(0);
      });

      test("keeps the listed order when two renamed tables reference each other", () => {
        const first = {
          ...child,
          after: {
            ...child.after,
            fields: { peerId: { type: "uuid", required: false, foreignKeyType: "Client" } },
          },
        } as const;
        const second = {
          ...renamedTable("Customer", "Client"),
          after: {
            name: "Client",
            pluralForm: "Clients",
            fields: { peerId: { type: "uuid", required: false, foreignKeyType: "Purchase" } },
          },
        } as const;

        expect(order(generateMigrationScript(stepsDiff(first, second)))).toEqual([
          "copyOrderToPurchase",
          "copyCustomerToClient",
        ]);
      });

      test("leaves the copy of a cycle to the author, in the first copy only", () => {
        const first = {
          ...child,
          after: {
            ...child.after,
            fields: { peerId: { type: "uuid", required: false, foreignKeyType: "Client" } },
          },
        } as const;
        const second = {
          ...renamedTable("Customer", "Client"),
          after: {
            name: "Client",
            pluralForm: "Clients",
            fields: { peerId: { type: "uuid", required: false, foreignKeyType: "Purchase" } },
          },
        } as const;

        const script = generateMigrationScript(stepsDiff(first, second));

        expect(countUnresolvedTodos(script, "migrate.ts")).toBe(1);
        expect(script).toContain(
          'void TODO("copy Purchase with the foreign key to Client set to null, then fill it in after the copy of Client");',
        );
      });

      test("names every table a cycle copy has to wait for", () => {
        const renamedWith = (previous: string, name: string, targets: string[]) =>
          ({
            ...renamedTable(previous, name),
            after: {
              name,
              pluralForm: `${name}s`,
              fields: Object.fromEntries(
                targets.map((target) => [
                  `${target.toLowerCase()}Id`,
                  { type: "uuid", required: false, foreignKeyType: target },
                ]),
              ),
            },
          }) as const;

        const script = generateMigrationScript(
          stepsDiff(
            renamedWith("OldA", "Alpha", ["Beta", "Gamma"]),
            renamedWith("OldB", "Beta", ["Alpha"]),
            renamedWith("OldC", "Gamma", ["Alpha"]),
          ),
        );

        expect(countUnresolvedTodos(script, "migrate.ts")).toBe(1);
        expect(script).toContain(
          'void TODO("copy Alpha with its foreign keys to Beta, Gamma set to null, then fill them in after the copies of Beta, Gamma");',
        );
      });

      test("starts a cycle at the table whose foreign keys into it are optional, and copies a table outside it after its parents", () => {
        const renamedPointing = (
          previous: string,
          name: string,
          target: string,
          required: boolean,
        ) =>
          ({
            ...renamedTable(previous, name),
            after: {
              name,
              pluralForm: `${name}s`,
              fields: { parentId: { type: "uuid", required, foreignKeyType: target } },
            },
          }) as const;

        const script = generateMigrationScript(
          stepsDiff(
            renamedPointing("Item", "Line", "Purchase", true),
            renamedPointing("Customer", "Client", "Purchase", false),
            renamedPointing("Order", "Purchase", "Client", true),
          ),
        );

        expect(order(script)).toEqual([
          "copyCustomerToClient",
          "copyOrderToPurchase",
          "copyItemToLine",
        ]);
        expect(countUnresolvedTodos(script, "migrate.ts")).toBe(1);
        expect(script).toContain(
          'void TODO("copy Client with the foreign key to Purchase set to null, then fill it in after the copy of Purchase");',
        );
      });

      test("keeps the listed order for tables that do not reference each other", () => {
        const script = generateMigrationScript(
          stepsDiff(renamedTable("User", "Person"), renamedTable("Team", "Group")),
        );

        expect(order(script)).toEqual(["copyUserToPerson", "copyTeamToGroup"]);
        expect(script).not.toContain("dependsOn:");
      });
    });

    test("orders the retarget of a foreign key after the copy of the table it points to", () => {
      const script = generateMigrationScript(
        stepsDiff(renamedTable("User", "Person"), {
          kind: "field_modified",
          tableName: "Order",
          fieldName: "ownerId",
          before: { type: "uuid", required: false, foreignKeyType: "Account" },
          after: { type: "uuid", required: false, foreignKeyType: "Person" },
        }),
      );

      expect(order(script)).toEqual(["copyUserToPerson", "updateOrderOwnerId"]);
      expect(script).toContain('updateOrderOwnerId: { dependsOn: ["copyUserToPerson"]');
    });

    test("orders the rename of a field after the copy of a table that a nested field of it points to", () => {
      const nested = (target: string): SnapshotFieldConfig => ({
        type: "nested",
        required: false,
        fields: { ownerId: { type: "uuid", required: false, foreignKeyType: target } },
      });
      const script = generateMigrationScript(
        stepsDiff(renamedTable("User", "Person"), {
          kind: "field_renamed",
          tableName: "Order",
          previousFieldName: "info",
          fieldName: "details",
          before: nested("User"),
          after: nested("Person"),
        }),
      );

      expect(order(script)).toEqual(["copyUserToPerson", "renameOrderDetails"]);
      expect(script).toContain('renameOrderDetails: { dependsOn: ["copyUserToPerson"]');
    });

    test.each<{ change: string; before: SnapshotFieldConfig; heading: string }>([
      {
        change: "the check of an added relation",
        before: { type: "string", required: false },
        heading: "// Check existing ownerEmail values against the new foreign key to User",
      },
      {
        change: "the repair of a relation moved to another key",
        before: {
          type: "string",
          required: false,
          foreignKeyType: "User",
          foreignKeyField: "code",
        },
        heading: "// Migrate ownerEmail references from User.code to User.email",
      },
    ])("orders $change after the change to the key it points at", ({ before, heading }) => {
      const script = generateMigrationScript(
        stepsDiff(
          {
            kind: "field_modified",
            tableName: "User",
            fieldName: "email",
            before: { type: "string", required: true },
            after: { type: "string", required: true, unique: true },
          },
          {
            kind: "field_modified",
            tableName: "Order",
            fieldName: "ownerEmail",
            before,
            after: {
              type: "string",
              required: false,
              foreignKeyType: "User",
              foreignKeyField: "email",
            },
          },
        ),
      );

      expect(script).toContain(heading);
      expect(script).toContain('updateOrderOwnerEmail: { dependsOn: ["updateUserEmail"]');
    });

    test("orders an index's duplicate resolution after the changes to the fields it covers", () => {
      const script = generateMigrationScript(
        stepsDiff(addedRequired("User", "name"), {
          kind: "index_added",
          tableName: "User",
          indexName: "name_org",
          after: { fields: ["name", "org"], unique: true },
        }),
      );

      expect(order(script)).toEqual(["populateUserName", "resolveUserName_org"]);
      expect(script).toContain('resolveUserName_org: { dependsOn: ["populateUserName"]');
    });

    test("keeps the statements for one field's change together, in the order they run", () => {
      const script = generateMigrationScript(
        stepsDiff({
          kind: "field_modified",
          tableName: "Item",
          fieldName: "price",
          before: { type: "decimal", scale: 2, required: true },
          after: { type: "decimal", scale: 4, required: true, unique: true },
        }),
      );

      expect(order(script)).toEqual(["updateItemPrice"]);
      expect(script.indexOf("Re-save existing Item rows")).toBeGreaterThan(-1);
      expect(script.indexOf("Re-save existing Item rows")).toBeLessThan(
        script.indexOf("Ensure price values are unique"),
      );
    });

    test("converts through a temporary field in its own step", () => {
      const script = generateMigrationScript(stepsDiff(), [
        {
          tableName: "User",
          fieldName: "name",
          tempFieldName: "nameMigrate",
          before: { type: "integer", required: true },
          after: { type: "string", required: true },
        },
      ]);

      expect(order(script)).toEqual(["convertUserName"]);
    });

    describe("note before a step that overwrites existing values", () => {
      const NOTE = [
        "// Overwrites existing values. Once this step commits it cannot be undone,",
        "// so check the values it writes before you deploy.",
      ].join("\n");
      const noteBefore = (script: string, stepName: string) =>
        script.includes(`${NOTE}\nasync function ${stepName}(`);

      test("is written before the duplicate resolution of an index", () => {
        const script = generateMigrationScript(
          stepsDiff({
            kind: "index_added",
            tableName: "User",
            indexName: "name_org",
            after: { fields: ["name", "org"], unique: true },
          }),
        );

        expect(noteBefore(script, "resolveUserName_org")).toBe(true);
      });

      test("is written before a field change that rewrites values", () => {
        const script = generateMigrationScript(
          stepsDiff({
            kind: "field_modified",
            tableName: "User",
            fieldName: "email",
            before: { type: "string", required: true },
            after: { type: "string", required: true, unique: true },
          }),
        );

        expect(noteBefore(script, "updateUserEmail")).toBe(true);
      });

      test("is written before the conversion through a temporary field", () => {
        const script = generateMigrationScript(stepsDiff(), [
          {
            tableName: "User",
            fieldName: "name",
            tempFieldName: "nameMigrate",
            before: { type: "integer", required: true },
            after: { type: "string", required: true },
          },
        ]);

        expect(noteBefore(script, "convertUserName")).toBe(true);
      });

      test("is not written before steps that only fill new columns or tables", () => {
        const script = generateMigrationScript(
          stepsDiff(
            addedRequired("User", "phone"),
            renamedField("User", "fullName", "displayName"),
            renamedTable("Account", "Person"),
          ),
        );

        expect(script).not.toContain("Overwrites existing values");
      });

      test("is not written before a field change that only adds nested members", () => {
        const script = generateMigrationScript(
          stepsDiff({
            kind: "field_modified",
            tableName: "User",
            fieldName: "address",
            before: {
              type: "nested",
              required: false,
              fields: { zip: { type: "string", required: false } },
            },
            after: {
              type: "nested",
              required: false,
              fields: { zipCode: { type: "string", required: false } },
            },
            memberRenames: [{ previousPath: ["zip"], path: ["zipCode"] }],
          }),
        );

        expect(order(script)).toEqual(["updateUserAddress"]);
        expect(script).not.toContain("Overwrites existing values");
      });

      test("is written before a nested member rename that makes the member unique", () => {
        const script = generateMigrationScript(
          stepsDiff({
            kind: "field_modified",
            tableName: "User",
            fieldName: "address",
            before: {
              type: "nested",
              required: false,
              fields: { zip: { type: "string", required: false } },
            },
            after: {
              type: "nested",
              required: false,
              fields: { zipCode: { type: "string", required: false, unique: true } },
            },
            memberRenames: [{ previousPath: ["zip"], path: ["zipCode"] }],
          }),
        );

        expect(noteBefore(script, "updateUserAddress")).toBe(true);
      });
    });

    test("names a step change<N> when its descriptive name cannot be a step name", () => {
      const longName = "a".repeat(70);
      const script = generateMigrationScript(
        stepsDiff(addedRequired("User", "email"), addedRequired("User", longName)),
      );

      expect(order(script)).toEqual(["populateUserEmail", "change2"]);
      expect(script).toContain(longName);
    });

    test("does not name a step after the helper that renames nested members", () => {
      const script = generateMigrationScript(
        stepsDiff(renamedField("Nested", "old", "member"), {
          kind: "field_modified",
          tableName: "User",
          fieldName: "address",
          before: {
            type: "nested",
            required: false,
            fields: { zip: { type: "string", required: false } },
          },
          after: {
            type: "nested",
            required: false,
            fields: { zipCode: { type: "string", required: false } },
          },
          memberRenames: [{ previousPath: ["zip"], path: ["zipCode"] }],
        }),
      );

      expect(order(script)).toEqual(["change1", "updateUserAddress"]);
      expect(script.match(/function renameNestedMember\(/g)).toHaveLength(1);
    });

    test("names the later of two steps with the same name change<N>", () => {
      const script = generateMigrationScript(
        stepsDiff(addedRequired("A", "bC"), addedRequired("AB", "c")),
      );

      expect(order(script)).toEqual(["populateABC", "change2"]);
      expect(script).toContain('.updateTable("AB")');
    });

    test("declares the statements of a change as a plain function and points the step at it", () => {
      const script = generateMigrationScript(breakingDiff);

      expect(script).toContain(
        [
          "async function populateUserEmail(trx: Transaction): Promise<void> {",
          "  // Populate email for existing User records",
          "  await trx",
          '    .updateTable("User")',
        ].join("\n"),
      );
      expect(script).toContain("populateUserEmail: { run: populateUserEmail },");
    });

    test("scaffolds a data-only migration as a single step", async () => {
      const result = await generateDataOnlyMigrationFiles({
        diff: createMockMigrationDiff({ requiresMigrationScript: true }),
        migrationsDir: tmpDir,
        migrationNumber: 1,
        snapshot,
      });
      const script = await fs.readFile(result.migrateFilePath, "utf-8");

      expect(analyzeMigrationScriptSource(script, result.migrateFilePath)).toEqual({
        kind: "steps",
        order: ["migrate"],
      });
    });

    test("typechecks a data-only step against the generated db.ts", async () => {
      const result = await generateDataOnlyMigrationFiles({
        diff: createMockMigrationDiff({ requiresMigrationScript: true }),
        migrationsDir: tmpDir,
        migrationNumber: 1,
        snapshot,
      });

      expect(getTypeScriptDiagnostics(result.migrateFilePath)).toEqual([]);
    }, 30_000);

    test.each([
      {
        name: "unit",
        fileName: MIGRATE_TEST_FILE_NAME,
        generate: generateMigrationTestScript,
      },
      {
        name: "PGlite",
        fileName: MIGRATE_PGLITE_TEST_FILE_NAME,
        generate: generateMigrationPgliteTestScript,
      },
    ])(
      "typechecks the $name test scaffold against a steps script",
      async ({ fileName, generate }) => {
        await generateDiffFiles(breakingDiff, tmpDir, 1, snapshot);
        const testPath = path.join(tmpDir, "0001", fileName);
        await fs.writeFile(testPath, generate(breakingDiff, "steps"));

        expect(getTypeScriptDiagnostics(testPath)).toEqual([]);
      },
      60_000,
    );

    const placeholderErrorCodes = async (
      diff: ReturnType<typeof stepsDiff>,
      previous: typeof snapshot,
      migrationNumber: number,
    ) => {
      const result = await generateDiffFiles(diff, tmpDir, migrationNumber, previous);
      return getTypeScriptDiagnostics(result.migrateFilePath!).map(({ code }) => code);
    };

    test("typechecks the TODO call of each added required field, which fails the migration until it is replaced", async () => {
      await expect(placeholderErrorCodes(breakingDiff, snapshot, 1)).resolves.toEqual([]);
      await expect(
        placeholderErrorCodes(
          stepsDiff(addedRequired("User", "email"), addedRequired("User", "phone")),
          snapshot,
          2,
        ),
      ).resolves.toEqual([]);
    }, 30_000);

    test("typechecks the copy of a renamed table's rows that skips ids already copied", async () => {
      const userSnapshot = createTestSnapshot({
        User: {
          name: "User",
          pluralForm: "Users",
          fields: { email: { type: "string", required: false } },
        },
      });

      await expect(
        placeholderErrorCodes(stepsDiff(renamedTable("User", "Person")), userSnapshot, 1),
      ).resolves.toEqual([]);
    }, 30_000);
  });

  describe("generateDiffFiles", () => {
    const previousSnapshot = createTestSnapshot({
      User: {
        name: "User",
        pluralForm: "Users",
        fields: {
          name: { type: "string", required: true },
        },
      },
    });

    test("should generate diff file without migration script for non-breaking changes", async () => {
      const diff = createMockMigrationDiff({
        changes: [
          {
            kind: "field_added",
            tableName: "User",
            fieldName: "email",
            after: { type: "string", required: false },
          },
        ],
      });

      const result = await generateDiffFiles(diff, tmpDir, 1, previousSnapshot);

      expect(result.migrationNumber).toBe(1);
      expect(result.diffFilePath).toBe(path.join(tmpDir, "0001", DIFF_FILE_NAME));
      expect(result.migrateFilePath).toBeUndefined();
      expect(result.dbTypesFilePath).toBeUndefined();

      const content = await fs.readFile(result.diffFilePath, "utf-8");
      const parsed = JSON.parse(content);
      expect(parsed.changes).toHaveLength(1);
      expect(parsed.changes[0].kind).toBe("field_added");
    });

    const breakingDiff = () =>
      createMockMigrationDiff({
        changes: [
          {
            kind: "field_added",
            tableName: "User",
            fieldName: "email",
            after: { type: "string", required: true },
          },
        ],
        hasBreakingChanges: true,
        breakingChanges: [
          { tableName: "User", fieldName: "email", reason: "Required field added" },
        ],
        requiresMigrationScript: true,
      });

    test("records temporal: true in diff.json when db.ts is generated with Temporal types", async () => {
      const result = await generateDiffFiles(
        breakingDiff(),
        tmpDir,
        1,
        previousSnapshot,
        undefined,
        [],
        { temporal: true },
      );

      const parsed = JSON.parse(await fs.readFile(result.diffFilePath, "utf-8"));
      expect(parsed.temporal).toBe(true);
    });

    test("records the date default in diff.json and leaves it out under the legacy default", async () => {
      const pinned = await generateDiffFiles(
        breakingDiff(),
        tmpDir,
        1,
        previousSnapshot,
        undefined,
        [],
        { temporal: false, dateDefault: "temporal" },
      );
      expect(JSON.parse(await fs.readFile(pinned.diffFilePath, "utf-8")).dateRepresentation).toBe(
        "temporal",
      );

      const legacy = await generateDiffFiles(breakingDiff(), tmpDir, 2, previousSnapshot);
      expect(JSON.parse(await fs.readFile(legacy.diffFilePath, "utf-8"))).not.toHaveProperty(
        "dateRepresentation",
      );
    });

    test("leaves temporal out of diff.json when db.ts is generated with Date types", async () => {
      const result = await generateDiffFiles(breakingDiff(), tmpDir, 1, previousSnapshot);

      const parsed = JSON.parse(await fs.readFile(result.diffFilePath, "utf-8"));
      expect(parsed).not.toHaveProperty("temporal");
    });

    test("leaves temporal out of diff.json when no db.ts is generated", async () => {
      const diff = createMockMigrationDiff({
        changes: [
          {
            kind: "field_added",
            tableName: "User",
            fieldName: "email",
            after: { type: "string", required: false },
          },
        ],
      });

      const result = await generateDiffFiles(diff, tmpDir, 1, previousSnapshot, undefined, [], {
        temporal: true,
      });

      const parsed = JSON.parse(await fs.readFile(result.diffFilePath, "utf-8"));
      expect(parsed).not.toHaveProperty("temporal");
    });

    test("should generate diff file with migration script and db types for breaking changes", async () => {
      const diff = createMockMigrationDiff({
        changes: [
          {
            kind: "field_added",
            tableName: "User",
            fieldName: "email",
            after: { type: "string", required: true },
          },
        ],
        hasBreakingChanges: true,
        breakingChanges: [
          { tableName: "User", fieldName: "email", reason: "Required field added" },
        ],
        requiresMigrationScript: true,
      });

      const result = await generateDiffFiles(diff, tmpDir, 1, previousSnapshot);

      expect(result.migrateFilePath).toBe(path.join(tmpDir, "0001", MIGRATE_FILE_NAME));
      expect(result.dbTypesFilePath).toBe(path.join(tmpDir, "0001", DB_TYPES_FILE_NAME));

      const scriptContent = await fs.readFile(result.migrateFilePath!, "utf-8");
      expect(scriptContent).toContain("export const steps = {");
      expect(scriptContent).toContain("Transaction");
      expect(scriptContent).toContain("email");

      const dbTypesContent = await fs.readFile(result.dbTypesFilePath!, "utf-8");
      expect(dbTypesContent).toContain("Transaction");
      expect(dbTypesContent).toContain("User");

      expect(result.pgliteSchemaFilePath).toBe(
        path.join(tmpDir, "0001", DB_PGLITE_SCHEMA_FILE_NAME),
      );
      const schemaContent = await fs.readFile(result.pgliteSchemaFilePath!, "utf-8");
      expect(schemaContent).toContain('CREATE TABLE IF NOT EXISTS "User" (');
      expect(schemaContent).toContain('"email" text');
      expect(schemaContent).not.toContain('"email" text NOT NULL');
    });

    test("compiles the PGlite test scaffold against the generated files", async () => {
      const diff = createMockMigrationDiff({
        changes: [
          {
            kind: "field_added",
            tableName: "User",
            fieldName: "email",
            after: { type: "string", required: true },
          },
        ],
        hasBreakingChanges: true,
        requiresMigrationScript: true,
      });
      await generateDiffFiles(diff, tmpDir, 1, previousSnapshot);
      const testPath = path.join(tmpDir, "0001", MIGRATE_PGLITE_TEST_FILE_NAME);
      await fs.writeFile(testPath, generateMigrationPgliteTestScript(diff, "steps"));

      // The scaffold pulls in the vitest and PGlite typings, which takes seconds on CI.
      expect(getTypeScriptDiagnostics(testPath)).toEqual([]);
    }, 60_000);

    test("should generate an unconditional batched copy script for field renames", async () => {
      const renamePreviousSnapshot = createTestSnapshot({
        User: {
          name: "User",
          pluralForm: "Users",
          fields: {
            fullName: { type: "string", required: false },
          },
        },
      });
      const diff = createMockMigrationDiff({
        changes: [
          {
            kind: "field_renamed",
            tableName: "User",
            fieldName: "displayName",
            previousFieldName: "fullName",
            before: { type: "string", required: false },
            after: { type: "string", required: false },
          },
        ],
        hasBreakingChanges: true,
        breakingChanges: [
          {
            tableName: "User",
            fieldName: "displayName",
            reason: "Field renamed from fullName to displayName",
          },
        ],
        requiresMigrationScript: true,
      });

      const result = await generateDiffFiles(diff, tmpDir, 1, renamePreviousSnapshot);

      const scriptContent = await fs.readFile(result.migrateFilePath!, "utf-8");
      expect(scriptContent).toContain("Copy User.fullName into displayName for every row");
      expect(scriptContent).toContain('.set((eb) => ({ displayName: eb.ref("fullName") }))');
      // Unconditional copy: no filter on the source field
      expect(scriptContent).not.toContain(".where(");
      expect(scriptContent).not.toContain("No data migration needed");

      const dbTypesContent = await fs.readFile(result.dbTypesFilePath!, "utf-8");
      expect(dbTypesContent).toContain("fullName: string | null;");
      expect(dbTypesContent).toContain("displayName: string | null;");
    });

    test("keeps constraint TODOs alongside a nested rename copy", () => {
      const before: SnapshotFieldConfig = {
        type: "nested",
        required: false,
        fields: {
          zip: { type: "string", required: true },
          geo: {
            type: "nested",
            required: false,
            array: true,
            fields: {
              lat: { type: "float", required: false },
              status: {
                type: "enum",
                required: false,
                allowedValues: [{ value: "old" }, { value: "keep" }],
              },
            },
          },
        },
      };
      const after: SnapshotFieldConfig = {
        type: "nested",
        required: false,
        fields: {
          zipCode: { type: "string", required: true },
          geo: {
            type: "nested",
            required: false,
            array: true,
            fields: {
              lat: { type: "float", required: true },
              lng: { type: "float", required: true },
              status: { type: "enum", required: false, allowedValues: [{ value: "keep" }] },
            },
          },
        },
      };
      const script = generateMigrationScript(
        createMockMigrationDiff({
          changes: [
            {
              kind: "field_modified",
              tableName: "User",
              fieldName: "address",
              before,
              after,
              memberRenames: [{ previousPath: ["zip"], path: ["zipCode"] }],
            },
          ],
          requiresMigrationScript: true,
        }),
      );
      expect(countUnresolvedTodos(script, "migrate.ts")).toBe(3);
      const copyPosition = script.indexOf('renameNestedMember(value, ["zip"], "zipCode")');
      expect(copyPosition).toBeGreaterThan(-1);
      for (const member of ["geo.lat", "geo.lng", "geo.status"]) {
        expect(script.indexOf(`TODO("migrate User.address.${member}:`)).toBeGreaterThan(
          copyPosition,
        );
      }
    });

    test("adds a duplicate-resolution TODO after the copy when a renamed member becomes unique", () => {
      const script = generateMigrationScript(
        createMockMigrationDiff({
          changes: [
            {
              kind: "field_modified",
              tableName: "User",
              fieldName: "address",
              before: {
                type: "nested",
                required: false,
                fields: { zip: { type: "string", required: false } },
              },
              after: {
                type: "nested",
                required: false,
                fields: { zipCode: { type: "string", required: false, unique: true } },
              },
              memberRenames: [{ previousPath: ["zip"], path: ["zipCode"] }],
            },
          ],
          requiresMigrationScript: true,
        }),
      );

      expect(countUnresolvedTodos(script, "migrate.ts")).toBe(1);
      const copyPosition = script.indexOf('renameNestedMember(value, ["zip"], "zipCode")');
      const todoPosition = script.indexOf(
        'void TODO("migrate User.address.zipCode: Unique constraint added to field")',
      );
      expect(copyPosition).toBeGreaterThan(-1);
      expect(todoPosition).toBeGreaterThan(copyPosition);
    });

    test("adds the same TODO without a copy when a member becomes unique in place", () => {
      const script = generateMigrationScript(
        createMockMigrationDiff({
          changes: [
            {
              kind: "field_modified",
              tableName: "User",
              fieldName: "address",
              before: {
                type: "nested",
                required: false,
                fields: { zip: { type: "string", required: false } },
              },
              after: {
                type: "nested",
                required: false,
                fields: { zip: { type: "string", required: false, unique: true } },
              },
            },
          ],
          requiresMigrationScript: true,
        }),
      );

      expect(countUnresolvedTodos(script, "migrate.ts")).toBe(1);
      expect(script).toContain(
        'void TODO("migrate User.address.zip: Unique constraint added to field")',
      );
      expect(script).not.toContain("Copy renamed members");
    });

    test("should generate a batched copy script for nested member renames", async () => {
      const previousSnapshot = createTestSnapshot({
        User: {
          name: "User",
          pluralForm: "Users",
          fields: {
            address: {
              type: "nested",
              required: false,
              fields: {
                zip: { type: "string", required: false },
                geo: {
                  type: "nested",
                  required: false,
                  array: true,
                  fields: { lat: { type: "float", required: false } },
                },
              },
            },
          },
        },
      });
      const diff = createMockMigrationDiff({
        changes: [
          {
            kind: "field_modified",
            tableName: "User",
            fieldName: "address",
            before: previousSnapshot.tables.User!.fields.address!,
            after: {
              type: "nested",
              required: false,
              fields: {
                zipCode: { type: "string", required: false },
                geo: {
                  type: "nested",
                  required: false,
                  array: true,
                  fields: { latitude: { type: "float", required: false } },
                },
              },
            },
            memberRenames: [
              { previousPath: ["zip"], path: ["zipCode"] },
              { previousPath: ["geo", "lat"], path: ["geo", "latitude"] },
            ],
          },
        ],
        hasBreakingChanges: true,
        breakingChanges: [
          { tableName: "User", fieldName: "address.zipCode", reason: "Nested member renamed" },
        ],
        requiresMigrationScript: true,
      });

      const result = await generateDiffFiles(diff, tmpDir, 1, previousSnapshot);

      const scriptContent = await fs.readFile(result.migrateFilePath!, "utf-8");
      expect(scriptContent).toContain(
        "Copy renamed members inside User.address: zip → zipCode, geo.lat → geo.latitude",
      );
      expect(scriptContent).toContain('.select(["id", "address"])');
      expect(scriptContent).toContain('renameNestedMember(value, ["zip"], "zipCode")');
      expect(scriptContent).toContain('renameNestedMember(value, ["geo", "lat"], "latitude")');
      expect(scriptContent).toContain("function renameNestedMember(");
      expect(scriptContent).toContain('let value: unknown = row["address"];');
      expect(scriptContent).toContain('.set({ ["address"]: value as never })');
      expect(scriptContent).not.toContain("No data migration needed");
    });

    test("keeps generated nested rename code valid for reserved-word field names", async () => {
      const previousSnapshot = createTestSnapshot({
        Item: {
          name: "Item",
          pluralForm: "Items",
          fields: {
            class: {
              type: "nested",
              required: false,
              fields: { row: { type: "string", required: false } },
            },
          },
        },
      });
      const diff = createMockMigrationDiff({
        changes: [
          {
            kind: "field_modified",
            tableName: "Item",
            fieldName: "class",
            before: previousSnapshot.tables.Item!.fields.class!,
            after: {
              type: "nested",
              required: false,
              fields: { trx: { type: "string", required: false } },
            },
            memberRenames: [{ previousPath: ["row"], path: ["trx"] }],
          },
        ],
        hasBreakingChanges: true,
        breakingChanges: [{ tableName: "Item", fieldName: "class.trx", reason: "renamed" }],
        requiresMigrationScript: true,
      });

      const result = await generateDiffFiles(diff, tmpDir, 1, previousSnapshot);

      const scriptContent = await fs.readFile(result.migrateFilePath!, "utf-8");
      expect(scriptContent).not.toMatch(/let class\b/);
      expect(scriptContent).toContain('let value: unknown = row["class"];');
      expect(scriptContent).toContain('renameNestedMember(value, ["row"], "trx")');
      expect(scriptContent).toContain('.set({ ["class"]: value as never })');
    });

    test("should add a duplicate-resolution block when a rename target gains unique", async () => {
      const { script } = await generateRenameFiles({
        tableName: "User",
        previousFieldName: "fullName",
        fieldName: "displayName",
        before: { type: "string", required: false },
        after: { type: "string", required: false, unique: true },
      });

      const copyPosition = script.indexOf('eb.ref("fullName")');
      const dedupePosition = script.indexOf(
        "Ensure displayName values are unique before adding constraint",
      );
      expect(copyPosition).toBeGreaterThan(-1);
      expect(dedupePosition).toBeGreaterThan(copyPosition);
    });

    test("adds a duplicate-resolution TODO after the copy when a member of a renamed field gains unique", async () => {
      const { script } = await generateRenameFiles({
        tableName: "User",
        previousFieldName: "address",
        fieldName: "place",
        before: {
          type: "nested",
          required: false,
          fields: {
            zip: { type: "string", required: false },
            price: { type: "decimal", required: false, scale: 3, unique: true },
          },
        },
        after: {
          type: "nested",
          required: false,
          fields: {
            zip: { type: "string", required: false, unique: true },
            price: { type: "decimal", required: false, scale: 2, unique: true },
          },
        },
      });

      expect(countUnresolvedTodos(script, "migrate.ts")).toBe(1);
      const copyPosition = script.indexOf('eb.ref("address")');
      const todoPosition = script.indexOf(
        'void TODO("migrate User.place.zip: Unique constraint added to field")',
      );
      expect(copyPosition).toBeGreaterThan(-1);
      expect(todoPosition).toBeGreaterThan(copyPosition);
    });

    test.each([
      ["decreases scale", 2, true, true],
      ["keeps scale", 3, true, false],
      ["increases scale", 4, true, false],
      ["decreases scale and drops unique", 2, undefined, false],
    ])(
      "decimal rename from a unique field that %s adds a dedupe block: %s",
      async (_label, afterScale, afterUnique, expectDedupe) => {
        const { script } = await generateRenameFiles({
          tableName: "Item",
          previousFieldName: "price",
          fieldName: "unitPrice",
          before: { type: "decimal", required: true, unique: true, scale: 3 },
          after: { type: "decimal", required: true, unique: afterUnique, scale: afterScale },
        });

        expect(script).toContain('eb.ref("price")');
        expect(script.includes("Ensure unitPrice values are unique before adding constraint")).toBe(
          expectDedupe,
        );
      },
    );

    test.each([
      ["decreases", 2, true],
      ["keeps", 3, false],
      ["increases", 4, false],
    ])(
      "decimal rename copy that %s scale includes a rounding warning: %s",
      async (_label, afterScale, expectWarning) => {
        const { script } = await generateRenameFiles({
          tableName: "Item",
          previousFieldName: "ratio",
          fieldName: "rate",
          before: { type: "decimal", required: false, scale: 3 },
          after: { type: "decimal", required: false, scale: afterScale },
        });

        expect(script).toContain('eb.ref("ratio")');
        expect(script.includes("WARNING: rate has a smaller decimal scale than ratio, so")).toBe(
          expectWarning,
        );
      },
    );

    test("decimal array rename copy that decreases scale warns that elements keep their digits", async () => {
      const { script } = await generateRenameFiles({
        tableName: "Item",
        previousFieldName: "ratios",
        fieldName: "rates",
        before: { type: "decimal", array: true, required: false, scale: 3 },
        after: { type: "decimal", array: true, required: false, scale: 2 },
      });

      expect(script).toContain(
        "WARNING: rates has a smaller decimal scale than ratios, and copied",
      );
      expect(script).toContain("until a GraphQL update rounds them");
      expect(script).not.toContain("rounded half-up");
    });

    test("should add a null-handling TODO when a rename target becomes required", async () => {
      const { result, script } = await generateRenameFiles({
        tableName: "User",
        previousFieldName: "fullName",
        fieldName: "displayName",
        before: { type: "string", required: false },
        after: { type: "string", required: true },
      });

      expect(script).toContain(
        'void TODO("resolve the null values of User.fullName that displayName cannot hold");',
      );
      expect(script).toContain('.set((eb) => ({ displayName: eb.ref("fullName") }))');

      const dbTypesContent = await fs.readFile(result.dbTypesFilePath!, "utf-8");
      expect(dbTypesContent).toContain("displayName: ColumnType<string | null, string, string>;");
    });

    test.each([
      ["stays required", true, true],
      ["stays optional", false, false],
    ])(
      "rename copy whose target %s has nothing to resolve",
      async (_label, beforeRequired, afterRequired) => {
        const { script } = await generateRenameFiles({
          tableName: "User",
          previousFieldName: "fullName",
          fieldName: "displayName",
          before: { type: "string", required: beforeRequired },
          after: { type: "string", required: afterRequired },
        });

        expect(script).toContain(
          `  // not pruned, so a stale value could otherwise resurface under displayName.
  await trx
    .updateTable("User")
    .set((eb) => ({ displayName: eb.ref("fullName") }))
    .execute();`,
        );
        expect(countUnresolvedTodos(script, "migrate.ts")).toBe(0);
      },
    );

    test("orders the null TODO, rounding warning, copy, and dedupe of a rename that tightens every constraint", async () => {
      const { script } = await generateRenameFiles({
        tableName: "Item",
        previousFieldName: "price",
        fieldName: "unitPrice",
        before: { type: "decimal", required: false, scale: 3 },
        after: { type: "decimal", required: true, unique: true, scale: 2 },
      });

      const positions = [
        'void TODO("resolve the null values of Item.price that unitPrice cannot hold");',
        "WARNING: unitPrice has a smaller decimal scale than price",
        '.set((eb) => ({ unitPrice: eb.ref("price") }))',
        "Ensure unitPrice values are unique before adding constraint",
      ].map((marker) => script.indexOf(marker));
      expect(positions[0]).toBeGreaterThan(-1);
      expect(positions).toEqual(positions.toSorted((a, b) => a - b));
    });

    test("should generate an id-preserving batched copy script for table renames", async () => {
      const renamePreviousSnapshot = createTestSnapshot({
        User: {
          name: "User",
          pluralForm: "Users",
          fields: {
            email: { type: "string", required: false },
          },
        },
      });
      const diff = createMockMigrationDiff({
        changes: [
          {
            kind: "table_renamed",
            tableName: "Person",
            previousTableName: "User",
            before: {
              name: "User",
              pluralForm: "Users",
              fields: { email: { type: "string", required: false } },
            },
            after: {
              name: "Person",
              pluralForm: "People",
              fields: { email: { type: "string", required: false } },
            },
          },
        ],
        hasBreakingChanges: true,
        breakingChanges: [{ tableName: "Person", reason: "Table renamed from User to Person" }],
        requiresMigrationScript: true,
      });

      const result = await generateDiffFiles(diff, tmpDir, 1, renamePreviousSnapshot);

      const scriptContent = await fs.readFile(result.migrateFilePath!, "utf-8");
      expect(scriptContent).toContain("Copy every User row into Person, preserving ids");
      expect(scriptContent).toContain('.selectFrom("User")');
      expect(scriptContent).toContain('.select(["id", "email"])');
      expect(scriptContent).toContain('.orderBy("id", "asc")');
      expect(scriptContent).toContain(".limit(100)");
      expect(scriptContent).toContain('trx.insertInto("Person").values(pending).execute()');
      expect(scriptContent).not.toContain("No data migration needed");

      const dbTypesContent = await fs.readFile(result.dbTypesFilePath!, "utf-8");
      expect(dbTypesContent).toContain("User: {");
      expect(dbTypesContent).toContain("Person: {");

      expect(getTypeScriptDiagnostics(result.migrateFilePath!)).toEqual([]);
    }, 15_000);

    test("should insert self-referential foreign keys as null and backfill them", async () => {
      const selfRefFields = {
        parentId: {
          type: "uuid",
          required: false,
          foreignKey: true,
          foreignKeyType: "Category",
          foreignKeyField: "id",
        },
      } as const;
      const renamedSelfRefFields = {
        parentId: { ...selfRefFields.parentId, foreignKeyType: "Section" },
      };
      const renamePreviousSnapshot = createTestSnapshot({
        Category: {
          name: "Category",
          pluralForm: "Categories",
          fields: { ...selfRefFields },
        },
      });
      const diff = createMockMigrationDiff({
        changes: [
          {
            kind: "table_renamed",
            tableName: "Section",
            previousTableName: "Category",
            before: {
              name: "Category",
              pluralForm: "Categories",
              fields: { ...selfRefFields },
            },
            after: {
              name: "Section",
              pluralForm: "Sections",
              fields: renamedSelfRefFields,
            },
          },
        ],
        hasBreakingChanges: true,
        breakingChanges: [
          { tableName: "Section", reason: "Table renamed from Category to Section" },
        ],
        requiresMigrationScript: true,
      });

      const result = await generateDiffFiles(diff, tmpDir, 1, renamePreviousSnapshot);

      const scriptContent = await fs.readFile(result.migrateFilePath!, "utf-8");
      expect(scriptContent).toContain(
        ".values(pending.map((row) => ({ ...row, parentId: null })))",
      );
      expect(scriptContent).toContain("Backfill the self-referential column(s)");
      const insertPosition = scriptContent.indexOf('insertInto("Section")');
      const backfillPosition = scriptContent.indexOf("Backfill the self-referential column(s)");
      expect(insertPosition).toBeGreaterThan(-1);
      expect(backfillPosition).toBeGreaterThan(insertPosition);
      expect(scriptContent).toContain('.updateTable("Section")');
      expect(scriptContent).toContain("const restored = { parentId: row.parentId };");
      expect(scriptContent).toContain(".set(restored)");
      expect(scriptContent).toContain("continue;");
      expect(scriptContent).toContain('.where("id", "=", row.id)');
      expect(scriptContent).not.toContain("whereRef");

      expect(getTypeScriptDiagnostics(result.migrateFilePath!)).toEqual([]);
    }, 15_000);

    test("should restore self-references on the copied rows and skip rows that have none to restore", async () => {
      const selfRefField = (foreignKeyType: string) =>
        ({
          type: "uuid",
          required: false,
          foreignKey: true,
          foreignKeyType,
          foreignKeyField: "id",
        }) as const;
      const selfRefFields = (foreignKeyType: string) => ({
        parentId: selfRefField(foreignKeyType),
        originId: selfRefField(foreignKeyType),
      });
      const renamePreviousSnapshot = createTestSnapshot({
        Category: { name: "Category", pluralForm: "Categories", fields: selfRefFields("Category") },
      });
      const diff = createMockMigrationDiff({
        changes: [
          {
            kind: "table_renamed",
            tableName: "Section",
            previousTableName: "Category",
            before: {
              name: "Category",
              pluralForm: "Categories",
              fields: selfRefFields("Category"),
            },
            after: { name: "Section", pluralForm: "Sections", fields: selfRefFields("Section") },
          },
        ],
        hasBreakingChanges: true,
        breakingChanges: [
          { tableName: "Section", reason: "Table renamed from Category to Section" },
        ],
        requiresMigrationScript: true,
      });
      const result = await generateDiffFiles(diff, tmpDir, 1, renamePreviousSnapshot);
      const { steps } = await importTypeScriptFile(result.migrateFilePath!);
      const { pgliteSchema } = await importTypeScriptFile(result.pgliteSchemaFilePath!);

      const ids = {
        root: "00000000-0000-0000-0000-000000000001",
        otherRoot: "00000000-0000-0000-0000-000000000002",
        child: "00000000-0000-0000-0000-000000000003",
        grandchild: "00000000-0000-0000-0000-000000000004",
      };
      type Row = { id: string; parentId: string | null; originId: string | null };
      const pglite = new PGlite();
      const db = createKyselyPGlite<{ Category: Row; Section: Row }>(pglite);
      try {
        await pglite.exec(pgliteSchema.tailordb);
        await pglite.exec(`
          CREATE TABLE update_log (table_name text);
          CREATE FUNCTION log_update() RETURNS trigger AS $$ BEGIN INSERT INTO update_log VALUES (TG_TABLE_NAME); RETURN NEW; END $$ LANGUAGE plpgsql;
          CREATE TRIGGER section_update AFTER UPDATE ON "Section" FOR EACH ROW EXECUTE FUNCTION log_update();
        `);
        await db
          .insertInto("Category")
          .values([
            { id: ids.root, parentId: null, originId: null },
            { id: ids.otherRoot, parentId: null, originId: null },
            { id: ids.child, parentId: ids.root, originId: null },
            { id: ids.grandchild, parentId: ids.child, originId: ids.root },
          ])
          .execute();

        await runMigrationSteps(steps, { transaction: (run) => db.transaction().execute(run) });

        expect(await db.selectFrom("Section").selectAll().orderBy("id").execute()).toEqual([
          { id: ids.root, parentId: null, originId: null },
          { id: ids.otherRoot, parentId: null, originId: null },
          { id: ids.child, parentId: ids.root, originId: null },
          { id: ids.grandchild, parentId: ids.child, originId: ids.root },
        ]);
        const updates = await pglite.query<{ count: string }>(
          "SELECT count(*) AS count FROM update_log WHERE table_name = 'Section'",
        );
        expect(Number(updates.rows[0]!.count)).toBe(2);
      } finally {
        await db.destroy();
      }
    }, 30_000);

    test("should restore nested self-references on the copied rows and skip rows whose nested value holds no reference", async () => {
      const nestedFields = (foreignKeyType: string) =>
        ({
          info: {
            type: "nested",
            required: false,
            fields: {
              parentID: {
                type: "uuid",
                required: false,
                foreignKey: true,
                foreignKeyType,
                foreignKeyField: "id",
              },
            },
          },
        }) as const;
      const renamePreviousSnapshot = createTestSnapshot({
        Node: { name: "Node", pluralForm: "Nodes", fields: nestedFields("Node") },
      });
      const diff = createMockMigrationDiff({
        changes: [
          {
            kind: "table_renamed",
            tableName: "Vertex",
            previousTableName: "Node",
            before: { name: "Node", pluralForm: "Nodes", fields: nestedFields("Node") },
            after: { name: "Vertex", pluralForm: "Vertices", fields: nestedFields("Vertex") },
          },
        ],
        hasBreakingChanges: true,
        breakingChanges: [{ tableName: "Vertex", reason: "Table renamed from Node to Vertex" }],
        requiresMigrationScript: true,
      });
      const result = await generateDiffFiles(diff, tmpDir, 1, renamePreviousSnapshot);
      const { steps } = await importTypeScriptFile(result.migrateFilePath!);
      const { pgliteSchema } = await importTypeScriptFile(result.pgliteSchemaFilePath!);

      const ids = {
        root: "00000000-0000-0000-0000-000000000011",
        otherRoot: "00000000-0000-0000-0000-000000000012",
        child: "00000000-0000-0000-0000-000000000013",
        emptyReference: "00000000-0000-0000-0000-000000000014",
      };
      type Row = { id: string; info: { parentID: string | null } | null };
      const pglite = new PGlite();
      const db = createKyselyPGlite<{ Node: Row; Vertex: Row }>(pglite);
      try {
        await pglite.exec(pgliteSchema.tailordb);
        await pglite.exec(`
          CREATE TABLE update_log (table_name text);
          CREATE FUNCTION log_update() RETURNS trigger AS $$ BEGIN INSERT INTO update_log VALUES (TG_TABLE_NAME); RETURN NEW; END $$ LANGUAGE plpgsql;
          CREATE TRIGGER vertex_update AFTER UPDATE ON "Vertex" FOR EACH ROW EXECUTE FUNCTION log_update();
        `);
        await db
          .insertInto("Node")
          .values([
            { id: ids.root, info: null },
            { id: ids.otherRoot, info: null },
            { id: ids.child, info: { parentID: ids.root } },
            { id: ids.emptyReference, info: { parentID: null } },
          ])
          .execute();

        await runMigrationSteps(steps, { transaction: (run) => db.transaction().execute(run) });

        expect(await db.selectFrom("Vertex").selectAll().orderBy("id").execute()).toEqual([
          { id: ids.root, info: null },
          { id: ids.otherRoot, info: null },
          { id: ids.child, info: { parentID: ids.root } },
          { id: ids.emptyReference, info: { parentID: null } },
        ]);
        const updates = await pglite.query<{ count: string }>(
          "SELECT count(*) AS count FROM update_log WHERE table_name = 'Vertex'",
        );
        expect(Number(updates.rows[0]!.count)).toBe(1);
      } finally {
        await db.destroy();
      }
    }, 30_000);

    test("should insert self-referential foreign keys inside a nested field as null and backfill the nested column", async () => {
      const nestedFields = (foreignKeyType: string, array: boolean) =>
        ({
          links: {
            type: "nested",
            required: false,
            array,
            fields: {
              parentID: {
                type: "uuid",
                required: false,
                foreignKey: true,
                foreignKeyType,
                foreignKeyField: "id",
              },
              label: { type: "string", required: false },
            },
          },
        }) as const;
      const renamePreviousSnapshot = createTestSnapshot({
        Node: { name: "Node", pluralForm: "Nodes", fields: nestedFields("Node", true) },
      });
      const diff = createMockMigrationDiff({
        changes: [
          {
            kind: "table_renamed",
            tableName: "Vertex",
            previousTableName: "Node",
            before: { name: "Node", pluralForm: "Nodes", fields: nestedFields("Node", true) },
            after: { name: "Vertex", pluralForm: "Vertices", fields: nestedFields("Vertex", true) },
          },
        ],
        hasBreakingChanges: true,
        breakingChanges: [{ tableName: "Vertex", reason: "Table renamed from Node to Vertex" }],
        requiresMigrationScript: true,
      });

      const result = await generateDiffFiles(diff, tmpDir, 1, renamePreviousSnapshot);

      const scriptContent = await fs.readFile(result.migrateFilePath!, "utf-8");
      expect(scriptContent).toContain(
        '.values(pending.map((row) => ({ ...row, links: clearNestedReferences(row.links, ["parentID"]) })))',
      );
      const insertPosition = scriptContent.indexOf('insertInto("Vertex")');
      const backfillPosition = scriptContent.indexOf("Backfill the self-referential column(s)");
      expect(backfillPosition).toBeGreaterThan(insertPosition);
      expect(scriptContent).toContain('.select(["id", "links"])');
      expect(scriptContent).toContain("const restored = { links: row.links };");
      expect(scriptContent).toContain(".set(restored)");
      expect(scriptContent).not.toContain("whereRef");

      expect(getTypeScriptDiagnostics(result.migrateFilePath!)).toEqual([]);
    }, 15_000);

    test("should clear and restore a self-referential column named __proto__ as an own property", async () => {
      const selfRefColumn = (foreignKeyType: string) => ({
        type: "uuid",
        required: false,
        foreignKey: true,
        foreignKeyType,
        foreignKeyField: "id",
      });
      const fieldsFor = (foreignKeyType: string) =>
        Object.fromEntries([["__proto__", selfRefColumn(foreignKeyType)]]) as Record<
          string,
          ReturnType<typeof selfRefColumn>
        >;
      const renamePreviousSnapshot = createTestSnapshot({
        Node: { name: "Node", pluralForm: "Nodes", fields: fieldsFor("Node") },
      });
      const diff = createMockMigrationDiff({
        changes: [
          {
            kind: "table_renamed",
            tableName: "Vertex",
            previousTableName: "Node",
            before: { name: "Node", pluralForm: "Nodes", fields: fieldsFor("Node") },
            after: { name: "Vertex", pluralForm: "Vertices", fields: fieldsFor("Vertex") },
          },
        ],
        hasBreakingChanges: true,
        breakingChanges: [{ tableName: "Vertex", reason: "Table renamed from Node to Vertex" }],
        requiresMigrationScript: true,
      });

      const result = await generateDiffFiles(diff, tmpDir, 1, renamePreviousSnapshot);

      const scriptContent = await fs.readFile(result.migrateFilePath!, "utf-8");
      expect(scriptContent).toContain('({ ...row, ["__proto__"]: null })');
      expect(scriptContent).toContain('const restored = { ["__proto__"]: row["__proto__"] };');
      expect(scriptContent).not.toContain("__proto__: null");
    }, 15_000);

    test("should not emit the nested reference helper for a rename without nested self-references", async () => {
      const renamePreviousSnapshot = createTestSnapshot({
        User: { name: "User", pluralForm: "Users", fields: {} },
      });
      const diff = createMockMigrationDiff({
        changes: [
          {
            kind: "table_renamed",
            tableName: "Person",
            previousTableName: "User",
            before: { name: "User", pluralForm: "Users", fields: {} },
            after: { name: "Person", pluralForm: "People", fields: {} },
          },
        ],
        hasBreakingChanges: true,
        breakingChanges: [{ tableName: "Person", reason: "Table renamed from User to Person" }],
        requiresMigrationScript: true,
      });

      const result = await generateDiffFiles(diff, tmpDir, 1, renamePreviousSnapshot);

      const scriptContent = await fs.readFile(result.migrateFilePath!, "utf-8");
      expect(scriptContent).not.toContain("clearNestedReferences");
    }, 15_000);

    test("should not scaffold a reference fixup for a retarget that follows a table rename", async () => {
      const renamePreviousSnapshot = createTestSnapshot({
        User: {
          name: "User",
          pluralForm: "Users",
          fields: {},
        },
        Order: {
          name: "Order",
          pluralForm: "Orders",
          fields: {
            ownerId: {
              type: "uuid",
              required: false,
              foreignKey: true,
              foreignKeyType: "User",
              foreignKeyField: "id",
            },
          },
        },
      });
      const diff = createMockMigrationDiff({
        changes: [
          {
            kind: "table_renamed",
            tableName: "Person",
            previousTableName: "User",
            before: { name: "User", pluralForm: "Users", fields: {} },
            after: { name: "Person", pluralForm: "People", fields: {} },
          },
          {
            kind: "field_modified",
            tableName: "Order",
            fieldName: "ownerId",
            before: {
              type: "uuid",
              required: false,
              foreignKey: true,
              foreignKeyType: "User",
              foreignKeyField: "id",
            },
            after: {
              type: "uuid",
              required: false,
              foreignKey: true,
              foreignKeyType: "Person",
              foreignKeyField: "id",
            },
          },
        ],
        hasBreakingChanges: true,
        breakingChanges: [{ tableName: "Person", reason: "Table renamed from User to Person" }],
        requiresMigrationScript: true,
      });

      const result = await generateDiffFiles(diff, tmpDir, 1, renamePreviousSnapshot);

      const scriptContent = await fs.readFile(result.migrateFilePath!, "utf-8");
      expect(scriptContent).toContain('trx.insertInto("Person")');
      expect(scriptContent).not.toContain("Migrate ownerId references");
    });

    test("should include description in diff file if provided", async () => {
      const diff = createMockMigrationDiff();

      const result = await generateDiffFiles(
        diff,
        tmpDir,
        1,
        previousSnapshot,
        "add user email field",
      );

      const content = await fs.readFile(result.diffFilePath, "utf-8");
      const parsed = JSON.parse(content);
      expect(parsed.description).toBe("add user email field");
    });

    test("should not generate migration script for field removal", async () => {
      const snapshotWithOldField = createTestSnapshot({
        User: {
          name: "User",
          pluralForm: "Users",
          fields: {
            name: { type: "string", required: true },
            oldField: { type: "string", required: false },
          },
        },
      });

      const diff = createMockMigrationDiff({
        changes: [
          {
            kind: "field_removed",
            tableName: "User",
            fieldName: "oldField",
            before: { type: "string", required: false },
          },
        ],
      });

      const result = await generateDiffFiles(diff, tmpDir, 1, snapshotWithOldField);

      // migrate.ts is not generated for field removal
      expect(result.migrateFilePath).toBeUndefined();
      expect(result.dbTypesFilePath).toBeUndefined();
    });

    test("should scaffold a batched normalization for a compatible field type change", async () => {
      const snapshotWithIntegerAge = createTestSnapshot({
        User: {
          name: "User",
          pluralForm: "Users",
          fields: {
            age: { type: "integer", required: false },
          },
        },
      });

      const diff = createMockMigrationDiff({
        changes: [
          {
            kind: "field_type_modified",
            tableName: "User",
            fieldName: "age",
            before: { type: "integer", required: false },
            after: { type: "float", required: false },
          },
        ],
        hasBreakingChanges: true,
        breakingChanges: [
          {
            tableName: "User",
            fieldName: "age",
            reason: "Field type changed from integer to float",
          },
        ],
        requiresMigrationScript: true,
      });

      const result = await generateDiffFiles(diff, tmpDir, 1, snapshotWithIntegerAge);

      const scriptContent = await fs.readFile(result.migrateFilePath!, "utf-8");
      expect(scriptContent).toContain("Normalize User.age from integer to float");
      expect(scriptContent).toContain('.where("age", "is not", null)');
      expect(scriptContent).toContain('.orderBy("id", "asc")');
      expect(scriptContent).toContain(".limit(100)");
      expect(scriptContent).toContain("const sourceValue = row.age");
      expect(scriptContent).toContain("if (sourceValue === null) continue");
      expect(scriptContent).toContain(
        'const normalizedValue = TODO("normalize User.age to a value the active integer type accepts and the float type can cast");',
      );
      expect(scriptContent).toContain("if (Object.is(normalizedValue, sourceValue)) continue");
      expect(scriptContent).toContain('.set({ ["age"]: normalizedValue })');

      expect(countUnresolvedTodos(scriptContent, "migrate.ts")).toBe(1);
      expect(getTypeScriptDiagnostics(result.migrateFilePath!)).toEqual([]);

      await fs.writeFile(
        result.migrateFilePath!,
        scriptContent.replace(/TODO\("[^"]*"\)/, "sourceValue"),
      );
      expect(getTypeScriptDiagnostics(result.migrateFilePath!)).toEqual([]);
    }, 15_000);

    test("should use a data property when normalizing a field named __proto__", async () => {
      const snapshot = createTestSnapshot({
        User: {
          name: "User",
          pluralForm: "Users",
          fields: Object.fromEntries([["__proto__", { type: "integer", required: false }]]),
        },
      });
      const diff = createMockMigrationDiff({
        changes: [
          {
            kind: "field_type_modified",
            tableName: "User",
            fieldName: "__proto__",
            before: { type: "integer", required: false },
            after: { type: "float", required: false },
          },
        ],
        hasBreakingChanges: true,
        breakingChanges: [
          {
            tableName: "User",
            fieldName: "__proto__",
            reason: "Field type changed from integer to float",
          },
        ],
        requiresMigrationScript: true,
      });

      const result = await generateDiffFiles(diff, tmpDir, 1, snapshot);
      const scriptContent = await fs.readFile(result.migrateFilePath!, "utf-8");

      expect(scriptContent).toContain('.set({ ["__proto__"]: normalizedValue })');
    });

    test("should fail closed on unresolved duplicates when a table change adds unique", async () => {
      const snapshotWithIntegerAge = createTestSnapshot({
        User: {
          name: "User",
          pluralForm: "Users",
          fields: {
            age: { type: "integer", required: false, unique: false },
          },
        },
      });
      const diff = createMockMigrationDiff({
        changes: [
          {
            kind: "field_type_modified",
            tableName: "User",
            fieldName: "age",
            before: { type: "integer", required: false, unique: false },
            after: { type: "float", required: false, unique: true },
          },
        ],
        hasBreakingChanges: true,
        breakingChanges: [
          {
            tableName: "User",
            fieldName: "age",
            reason: "Field type changed from integer to float",
          },
          {
            tableName: "User",
            fieldName: "age",
            reason: "Unique constraint added to field",
          },
        ],
        requiresMigrationScript: true,
      });

      const result = await generateDiffFiles(diff, tmpDir, 1, snapshotWithIntegerAge);
      const scriptContent = await fs.readFile(result.migrateFilePath!, "utf-8");

      expect(scriptContent).toContain("Normalize User.age from integer to float");
      expect(scriptContent).toContain(
        'TODO("resolve the duplicate User.age values before the unique constraint is added");',
      );
    });

    // Array-to-single-value changes remain unsupported until rename-based
    // expand-contract migrations are available.

    test("should generate migration script for unique constraint addition", async () => {
      const snapshotWithoutUnique = createTestSnapshot({
        User: {
          name: "User",
          pluralForm: "Users",
          fields: {
            email: { type: "string", required: true, unique: false },
          },
        },
      });

      const diff = createMockMigrationDiff({
        changes: [
          {
            kind: "field_modified",
            tableName: "User",
            fieldName: "email",
            before: { type: "string", required: true, unique: false },
            after: { type: "string", required: true, unique: true },
          },
        ],
        hasBreakingChanges: true,
        breakingChanges: [
          { tableName: "User", fieldName: "email", reason: "Unique constraint added to field" },
        ],
        requiresMigrationScript: true,
      });

      const result = await generateDiffFiles(diff, tmpDir, 1, snapshotWithoutUnique);

      expect(result.migrateFilePath).toBeDefined();

      const scriptContent = await fs.readFile(result.migrateFilePath!, "utf-8");
      expect(scriptContent).toContain("email");
      expect(scriptContent).toContain("unique");
    });

    test("should generate migration script for unique index addition", async () => {
      const snapshotWithoutIndex = createTestSnapshot({
        User: {
          name: "User",
          pluralForm: "Users",
          fields: {
            name: { type: "string", required: true },
            org: { type: "string", required: true },
          },
        },
      });

      const diff = createMockMigrationDiff({
        changes: [
          {
            kind: "index_added",
            tableName: "User",
            indexName: "name_org",
            after: { fields: ["name", "org"], unique: true },
          },
        ],
        hasBreakingChanges: true,
        breakingChanges: [
          { tableName: "User", reason: 'Unique constraint added to index "name_org"' },
        ],
        requiresMigrationScript: true,
      });

      const result = await generateDiffFiles(diff, tmpDir, 1, snapshotWithoutIndex);

      expect(result.migrateFilePath).toBeDefined();

      const scriptContent = await fs.readFile(result.migrateFilePath!, "utf-8");
      expect(scriptContent).toContain('.groupBy(["name", "org"])');
      expect(scriptContent).toContain('.where("name", "=", dup.name)');
      expect(scriptContent).toContain('.where("org", "=", dup.org)');
      expect(scriptContent).not.toContain("No data migration needed");
    });

    const serialField: SnapshotFieldConfig = {
      type: "string",
      required: true,
      serial: { start: 1, format: "INV-%05d" },
    };

    test.each<{
      change: string;
      indexes?: Record<string, SnapshotIndexConfig>;
      diffChange: DiffChange;
    }>([
      {
        change: "a unique constraint added to it",
        diffChange: {
          kind: "field_modified",
          tableName: "Invoice",
          fieldName: "invoiceNo",
          before: serialField,
          after: { ...serialField, unique: true },
        },
      },
      {
        change: "a unique index led by it",
        diffChange: {
          kind: "index_added",
          tableName: "Invoice",
          indexName: "invoiceNo_tenant",
          after: { fields: ["invoiceNo", "tenantId"], unique: true },
        },
      },
      {
        change: "the index led by it made unique",
        indexes: { invoiceNo_tenant: { fields: ["invoiceNo", "tenantId"], unique: false } },
        diffChange: {
          kind: "index_modified",
          tableName: "Invoice",
          indexName: "invoiceNo_tenant",
          before: { fields: ["invoiceNo", "tenantId"], unique: false },
          after: { fields: ["invoiceNo", "tenantId"], unique: true },
        },
      },
    ])(
      "typechecks the new values given to duplicates of a serial field after $change",
      async ({ indexes, diffChange }) => {
        const previous = createTestSnapshot({
          Invoice: {
            name: "Invoice",
            pluralForm: "Invoices",
            fields: { invoiceNo: serialField, tenantId: { type: "string", required: true } },
            ...(indexes && { indexes }),
          },
        });
        const diff = createMockMigrationDiff({
          changes: [diffChange],
          hasBreakingChanges: true,
          requiresMigrationScript: true,
        });

        const result = await generateDiffFiles(diff, tmpDir, 1, previous);
        const source = await fs.readFile(result.migrateFilePath!, "utf8");
        expect(countUnresolvedTodos(source, "migrate.ts")).toBe(1);
        await fs.writeFile(result.migrateFilePath!, replaceTodoCalls(source, '"INV-99999"'));

        expect(getTypeScriptDiagnostics(result.migrateFilePath!)).toEqual([]);
      },
      30_000,
    );

    test("should generate migration script when an existing index gains unique", async () => {
      const snapshotWithIndex = createTestSnapshot({
        User: {
          name: "User",
          pluralForm: "Users",
          fields: {
            name: { type: "string", required: true },
          },
          indexes: {
            name_idx: { fields: ["name"], unique: false },
          },
        },
      });

      const diff = createMockMigrationDiff({
        changes: [
          {
            kind: "index_modified",
            tableName: "User",
            indexName: "name_idx",
            before: { fields: ["name"], unique: false },
            after: { fields: ["name"], unique: true },
          },
        ],
        hasBreakingChanges: true,
        breakingChanges: [
          { tableName: "User", reason: 'Unique constraint added to index "name_idx"' },
        ],
        requiresMigrationScript: true,
      });

      const result = await generateDiffFiles(diff, tmpDir, 1, snapshotWithIndex);

      const scriptContent = await fs.readFile(result.migrateFilePath!, "utf-8");
      expect(scriptContent).toContain('.groupBy(["name"])');
      expect(scriptContent).not.toContain("No data migration needed");
    });

    test("should re-save decimal values before resolving unique index duplicates", async () => {
      const previous = createTestSnapshot({
        Item: {
          name: "Item",
          pluralForm: "Items",
          fields: {
            price: { type: "decimal", required: true, scale: 4 },
          },
        },
      });
      const current = createTestSnapshot({
        Item: {
          name: "Item",
          pluralForm: "Items",
          fields: {
            price: { type: "decimal", required: true, scale: 2 },
          },
          indexes: {
            price_idx: { fields: ["price"], unique: true },
          },
        },
      });
      const diff = compareSnapshots(
        normalizeSchemaSnapshot(previous),
        normalizeSchemaSnapshot(current),
      );

      const result = await generateDiffFiles(diff, tmpDir, 1, previous);
      const scriptContent = await fs.readFile(result.migrateFilePath!, "utf-8");
      const decimalUpdatePosition = scriptContent.indexOf(".set({ price: row.price })");
      const indexDedupePosition = scriptContent.indexOf('.groupBy(["price"])');

      expect(decimalUpdatePosition).toBeGreaterThan(-1);
      expect(indexDedupePosition).toBeGreaterThan(-1);
      expect(decimalUpdatePosition).toBeLessThan(indexDedupePosition);
    });

    test("should scope unique migrations for multiple fields independently", async () => {
      const snapshotWithoutUnique = createTestSnapshot({
        User: {
          name: "User",
          pluralForm: "Users",
          fields: {
            email: { type: "string", required: true, unique: false },
            username: { type: "string", required: true, unique: false },
          },
        },
      });

      const diff = createMockMigrationDiff({
        changes: ["email", "username"].map((fieldName) => ({
          kind: "field_modified" as const,
          tableName: "User",
          fieldName,
          before: { type: "string" as const, required: true, unique: false },
          after: { type: "string" as const, required: true, unique: true },
        })),
        hasBreakingChanges: true,
        breakingChanges: [
          { tableName: "User", fieldName: "email", reason: "Unique constraint added to field" },
          {
            tableName: "User",
            fieldName: "username",
            reason: "Unique constraint added to field",
          },
        ],
        requiresMigrationScript: true,
      });

      const result = await generateDiffFiles(diff, tmpDir, 1, snapshotWithoutUnique);
      const scriptContent = await fs.readFile(result.migrateFilePath!, "utf-8");

      expect(scriptContent.match(/\{\n {4}const duplicates =/g) ?? []).toHaveLength(2);
    });

    test("should scope foreign key migrations for multiple fields independently", async () => {
      const snapshotWithOldReferences = createTestSnapshot({
        Order: {
          name: "Order",
          pluralForm: "Orders",
          fields: {
            parentId: {
              type: "uuid",
              required: true,
              foreignKeyType: "LegacyParent",
            },
            ownerId: {
              type: "uuid",
              required: true,
              foreignKeyType: "LegacyOwner",
            },
          },
        },
      });

      const changes = [
        { fieldName: "parentId", beforeType: "LegacyParent", afterType: "Parent" },
        { fieldName: "ownerId", beforeType: "LegacyOwner", afterType: "Owner" },
      ];
      const diff = createMockMigrationDiff({
        changes: changes.map(({ fieldName, beforeType, afterType }) => ({
          kind: "field_modified" as const,
          tableName: "Order",
          fieldName,
          before: { type: "uuid" as const, required: true, foreignKeyType: beforeType },
          after: { type: "uuid" as const, required: true, foreignKeyType: afterType },
        })),
        hasBreakingChanges: true,
        breakingChanges: changes.map(({ fieldName, beforeType, afterType }) => ({
          tableName: "Order",
          fieldName,
          reason: `Foreign key target changed from ${beforeType} to ${afterType}`,
        })),
        requiresMigrationScript: true,
      });

      const result = await generateDiffFiles(diff, tmpDir, 1, snapshotWithOldReferences);
      const scriptContent = await fs.readFile(result.migrateFilePath!, "utf-8");

      expect(scriptContent.match(/\{\n {4}const orphanedRecords =/g) ?? []).toHaveLength(2);
    });

    describe("references that point at no record", () => {
      const first = "00000000-0000-0000-0000-000000000001";
      const second = "00000000-0000-0000-0000-000000000002";
      const third = "00000000-0000-0000-0000-000000000003";
      const missing = "00000000-0000-0000-0000-000000000009";
      const reference = (table: string, field = "id") =>
        ({ foreignKey: true, foreignKeyType: table, foreignKeyField: field }) as const;
      const user = {
        name: "User",
        pluralForm: "Users",
        fields: { code: { type: "string", required: true, unique: true } },
      } as const;
      const userWithEmail = {
        ...user,
        fields: { ...user.fields, email: { type: "string", required: true, unique: true } },
      } as const;
      const order = (ownerId: SnapshotFieldConfig) => ({
        name: "Order",
        pluralForm: "Orders",
        fields: { ownerId },
      });
      const uuid = { type: "uuid", required: false } as const;
      const string = { type: "string", required: false } as const;

      const generate = async (
        previous: SchemaSnapshot["tables"],
        current: SchemaSnapshot["tables"],
      ) => {
        const diff = compareSnapshots(
          normalizeSchemaSnapshot(createTestSnapshot(previous)),
          normalizeSchemaSnapshot(createTestSnapshot(current)),
        );
        return generateDiffFiles(diff, tmpDir, 1, createTestSnapshot(previous));
      };

      test.each<{
        change: string;
        previous: SchemaSnapshot["tables"];
        current: SchemaSnapshot["tables"];
        fixtures: string;
        expected: (string | null)[];
      }>([
        {
          change: "an added relation",
          previous: { User: user, Order: order(uuid) },
          current: { User: user, Order: order({ ...uuid, ...reference("User") }) },
          fixtures: `INSERT INTO "User" (id, code) VALUES ('${first}', 'a');
            INSERT INTO "Order" (id, "ownerId") VALUES ('${first}', '${first}'), ('${second}', '${missing}'), ('${third}', NULL);`,
          expected: [first, null, null],
        },
        {
          change: "an added relation to a key other than id",
          previous: { User: user, Order: order(string) },
          current: { User: user, Order: order({ ...string, ...reference("User", "code") }) },
          fixtures: `INSERT INTO "User" (id, code) VALUES ('${first}', 'a');
            INSERT INTO "Order" (id, "ownerId") VALUES ('${first}', 'a'), ('${second}', 'z'), ('${third}', NULL);`,
          expected: ["a", null, null],
        },
        {
          change: "an added relation to its own table",
          previous: { Order: order(uuid) },
          current: { Order: order({ ...uuid, ...reference("Order") }) },
          fixtures: `INSERT INTO "Order" (id, "ownerId") VALUES ('${first}', NULL), ('${second}', '${first}'), ('${third}', '${missing}');`,
          expected: [null, first, null],
        },
        {
          change: "a relation retargeted to its own table",
          previous: { User: user, Order: order({ ...uuid, ...reference("User") }) },
          current: { User: user, Order: order({ ...uuid, ...reference("Order") }) },
          fixtures: `INSERT INTO "User" (id, code) VALUES ('${missing}', 'a');
            INSERT INTO "Order" (id, "ownerId") VALUES ('${first}', NULL), ('${second}', '${first}'), ('${third}', '${missing}');`,
          expected: [null, first, null],
        },
        {
          change: "a relation moved to another key of the same table",
          previous: {
            User: userWithEmail,
            Order: order({ ...string, ...reference("User", "code") }),
          },
          current: {
            User: userWithEmail,
            Order: order({ ...string, ...reference("User", "email") }),
          },
          fixtures: `INSERT INTO "User" (id, code, email) VALUES ('${first}', 'a', 'a@example.com');
            INSERT INTO "Order" (id, "ownerId") VALUES ('${first}', 'a@example.com'), ('${second}', 'a'), ('${third}', NULL);`,
          expected: ["a@example.com", null, null],
        },
      ])(
        "clears the values that point at no record after $change",
        async ({ previous, current, fixtures, expected }) => {
          const result = await generate(previous, current);
          const source = await fs.readFile(result.migrateFilePath!, "utf8");
          expect(countUnresolvedTodos(source, "migrate.ts")).toBe(1);
          const edited = replaceTodoCalls(source, "null");
          await fs.writeFile(result.migrateFilePath!, edited);
          const { steps } = await importTypeScriptFile(result.migrateFilePath!);
          const { pgliteSchema } = await importTypeScriptFile(result.pgliteSchemaFilePath!);
          const pglite = new PGlite();
          const db = createKyselyPGlite(pglite);
          try {
            await pglite.exec(pgliteSchema.tailordb);
            await pglite.exec(fixtures);
            await runMigrationSteps(steps, { transaction: (run) => db.transaction().execute(run) });
            const { rows } = await pglite.query<{ ownerId: string | null }>(
              'SELECT "ownerId" FROM "Order" ORDER BY id',
            );
            expect(rows.map((row) => row.ownerId)).toEqual(expected);
          } finally {
            await db.destroy();
          }
          expect(getTypeScriptDiagnostics(result.migrateFilePath!)).toEqual([]);
        },
        30_000,
      );

      test("leaves the values of an array field to a TODO call", async () => {
        const uuids = { ...uuid, array: true } as const;
        const result = await generate(
          { User: user, Order: order(uuids) },
          { User: user, Order: order({ ...uuids, ...reference("User") }) },
        );
        const source = await fs.readFile(result.migrateFilePath!, "utf8");

        expect(countUnresolvedTodos(source, "migrate.ts")).toBe(1);
        expect(source).toContain(
          'void TODO("resolve the Order.ownerId elements that point at no User record");',
        );
        expect(getTypeScriptDiagnostics(result.migrateFilePath!)).toEqual([]);
      }, 30_000);

      test("resolves the values before the duplicates of a one-to-one relation", async () => {
        const result = await generate(
          { User: user, Order: order(uuid) },
          { User: user, Order: order({ ...uuid, unique: true, ...reference("User") }) },
        );
        const source = await fs.readFile(result.migrateFilePath!, "utf8");

        expect(source.indexOf("const orphanedRecords =")).toBeGreaterThan(-1);
        expect(source.indexOf("const orphanedRecords =")).toBeLessThan(
          source.indexOf("const duplicates ="),
        );
      });

      test("resolves the values before the null ones of a required relation are filled", async () => {
        const result = await generate(
          { User: user, Order: order(uuid) },
          { User: user, Order: order({ ...uuid, required: true, ...reference("User") }) },
        );
        const source = await fs.readFile(result.migrateFilePath!, "utf8");

        expect(source.indexOf("const orphanedRecords =")).toBeGreaterThan(-1);
        expect(source.indexOf("const orphanedRecords =")).toBeLessThan(
          source.indexOf('.where("ownerId", "is", null)'),
        );
      });
    });

    test.each([
      ["a required", true],
      ["an optional", false],
    ])(
      "should warn that decreasing the scale of %s decimal can round values",
      async (_label, required) => {
        const snapshotWithScale4 = createTestSnapshot({
          Item: {
            name: "Item",
            pluralForm: "Items",
            fields: {
              price: { type: "decimal", required, scale: 4 },
            },
          },
        });

        const diff = createMockMigrationDiff({
          changes: [
            {
              kind: "field_modified",
              tableName: "Item",
              fieldName: "price",
              before: { type: "decimal", required, scale: 4 },
              after: { type: "decimal", required, scale: 2 },
            },
          ],
          hasBreakingChanges: true,
          breakingChanges: [
            { tableName: "Item", fieldName: "price", reason: "Decimal scale changed from 4 to 2" },
          ],
          requiresMigrationScript: true,
        });

        const result = await generateDiffFiles(diff, tmpDir, 1, snapshotWithScale4);

        expect(result.migrateFilePath).toBeDefined();

        const scriptContent = await fs.readFile(result.migrateFilePath!, "utf-8");
        expect(scriptContent).toContain('.selectFrom("Item")');
        expect(scriptContent).toContain('.where("price", "is not", null)');
        expect(scriptContent).toContain('.orderBy("id", "asc")');
        expect(scriptContent).toContain(".limit(100)");
        expect(scriptContent).toContain('.where("id", ">", lastId)');
        expect(scriptContent).toContain(".set({ price: row.price })");
        expect(scriptContent).toContain('.where("price", "=", row.price)');
        expect(scriptContent).toContain("platform-side");
        expect(scriptContent).toContain("WARNING: Values that exceed the new scale may be rounded");
        expect(scriptContent).not.toContain("No data migration needed");
      },
    );

    test("should preserve optional-to-required migration, without a rounding warning, when decimal scale increases", async () => {
      const snapshotWithScale2 = createTestSnapshot({
        Item: {
          name: "Item",
          pluralForm: "Items",
          fields: {
            price: { type: "decimal", required: false, scale: 2 },
          },
        },
      });

      const diff = createMockMigrationDiff({
        changes: [
          {
            kind: "field_modified",
            tableName: "Item",
            fieldName: "price",
            before: { type: "decimal", required: false, scale: 2 },
            after: { type: "decimal", required: true, scale: 4 },
          },
        ],
        hasBreakingChanges: true,
        breakingChanges: [
          {
            tableName: "Item",
            fieldName: "price",
            reason: "Field changed from optional to required",
          },
        ],
        requiresMigrationScript: true,
      });

      const result = await generateDiffFiles(diff, tmpDir, 1, snapshotWithScale2);
      const scriptContent = await fs.readFile(result.migrateFilePath!, "utf-8");

      expect(scriptContent).toContain('.where("price", "is", null)');
      expect(scriptContent).toContain(".set({ price: row.price! })");
      expect(scriptContent).toContain(
        "your platform is confirmed to handle stored values across scale changes.\n  {",
      );
    });

    test("should preserve unique migration when decimal scale also changes", async () => {
      const snapshotWithScale4 = createTestSnapshot({
        Item: {
          name: "Item",
          pluralForm: "Items",
          fields: {
            price: { type: "decimal", required: true, unique: false, scale: 4 },
          },
        },
      });

      const diff = createMockMigrationDiff({
        changes: [
          {
            kind: "field_modified",
            tableName: "Item",
            fieldName: "price",
            before: { type: "decimal", required: true, unique: false, scale: 4 },
            after: { type: "decimal", required: true, unique: true, scale: 2 },
          },
        ],
        hasBreakingChanges: true,
        breakingChanges: [
          { tableName: "Item", fieldName: "price", reason: "Unique constraint added to field" },
        ],
        requiresMigrationScript: true,
      });

      const result = await generateDiffFiles(diff, tmpDir, 1, snapshotWithScale4);
      const scriptContent = await fs.readFile(result.migrateFilePath!, "utf-8");

      expect(scriptContent).toContain("const duplicates");
      expect(scriptContent).toContain(".set({ price: row.price })");
      expect(scriptContent.indexOf(".set({ price: row.price })")).toBeLessThan(
        scriptContent.indexOf("const duplicates"),
      );
    });

    test("should preserve required, unique, and scale migrations on the same decimal field", async () => {
      const snapshotWithScale2 = createTestSnapshot({
        Item: {
          name: "Item",
          pluralForm: "Items",
          fields: {
            price: { type: "decimal", required: false, unique: false, scale: 2 },
          },
        },
      });

      const diff = createMockMigrationDiff({
        changes: [
          {
            kind: "field_modified",
            tableName: "Item",
            fieldName: "price",
            before: { type: "decimal", required: false, unique: false, scale: 2 },
            after: { type: "decimal", required: true, unique: true, scale: 4 },
          },
        ],
        hasBreakingChanges: true,
        breakingChanges: [
          {
            tableName: "Item",
            fieldName: "price",
            reason: "Field changed from optional to required",
          },
          { tableName: "Item", fieldName: "price", reason: "Unique constraint added to field" },
          { tableName: "Item", fieldName: "price", reason: "Decimal scale changed from 2 to 4" },
        ],
        requiresMigrationScript: true,
      });

      const result = await generateDiffFiles(diff, tmpDir, 1, snapshotWithScale2);
      const scriptContent = await fs.readFile(result.migrateFilePath!, "utf-8");

      expect(scriptContent).toContain('.where("price", "is", null)');
      expect(scriptContent).toContain("const duplicates");
      expect(scriptContent).toContain(".set({ price: row.price! })");
    });

    test("should generate migration script for enum values removal", async () => {
      const allEnumValues = [
        { value: "PENDING" },
        { value: "IN_PROGRESS" },
        { value: "DONE" },
        { value: "CANCELLED" },
      ];
      const snapshotWithAllEnumValues = createTestSnapshot({
        Task: {
          name: "Task",
          pluralForm: "Tasks",
          fields: {
            status: { type: "enum", required: true, allowedValues: allEnumValues },
          },
        },
      });

      const diff = createMockMigrationDiff({
        changes: [
          {
            kind: "field_modified",
            tableName: "Task",
            fieldName: "status",
            before: { type: "enum", required: true, allowedValues: allEnumValues },
            after: {
              type: "enum",
              required: true,
              allowedValues: allEnumValues.slice(0, 3),
            },
          },
        ],
        hasBreakingChanges: true,
        breakingChanges: [
          { tableName: "Task", fieldName: "status", reason: "Enum values removed: CANCELLED" },
        ],
        requiresMigrationScript: true,
      });

      const result = await generateDiffFiles(diff, tmpDir, 1, snapshotWithAllEnumValues);

      expect(result.migrateFilePath).toBeDefined();

      const scriptContent = await fs.readFile(result.migrateFilePath!, "utf-8");
      expect(scriptContent).toContain("status");
      expect(scriptContent).toContain("CANCELLED");
      expect(scriptContent).toContain("removed enum values");
    });

    interface StoredValuesCase {
      name: string;
      before: SnapshotFieldConfig;
      after: SnapshotFieldConfig;
      /** What the script's one TODO is replaced with. */
      replacement: unknown;
      /** Whether the script locks the rows it reads. */
      locks?: boolean;
      /** Whether the script writes stored values back unchanged. */
      resaves?: boolean;
      stored: unknown[];
      expected: unknown[];
    }

    const enumArray = (required: boolean, ...values: string[]): SnapshotFieldConfig => ({
      type: "enum",
      array: true,
      required,
      allowedValues: values.map((value) => ({ value })),
    });
    const removedElements = {
      replacement: "ACTIVE",
      stored: [["DRAFT", "ARCHIVED", "CANCELLED", "DRAFT"], ["ARCHIVED", "ACTIVE", "ARCHIVED"], []],
      expected: [
        ["ACTIVE", "ARCHIVED", "ACTIVE", "ACTIVE"],
        ["ARCHIVED", "ACTIVE", "ARCHIVED"],
        [],
      ],
    };
    const city: SnapshotFieldConfig["fields"] = { city: { type: "string", required: true } };

    test.each<StoredValuesCase>([
      {
        ...removedElements,
        name: "a required enum array that loses values",
        before: enumArray(true, "ACTIVE", "ARCHIVED", "DRAFT", "CANCELLED"),
        after: enumArray(true, "ACTIVE", "ARCHIVED"),
      },
      {
        name: "an optional enum array that loses values",
        before: enumArray(false, "ACTIVE", "ARCHIVED", "DRAFT", "CANCELLED"),
        after: enumArray(false, "ACTIVE", "ARCHIVED"),
        replacement: removedElements.replacement,
        stored: [...removedElements.stored, null],
        expected: [...removedElements.expected, null],
      },
      {
        name: "an array that becomes required",
        before: { type: "string", array: true, required: false },
        after: { type: "string", array: true, required: true },
        replacement: ["filled"],
        locks: true,
        stored: [null, ["kept"], []],
        expected: [["filled"], ["kept"], []],
      },
      {
        name: "an object that becomes required",
        before: { type: "nested", required: false, fields: city },
        after: { type: "nested", required: true, fields: city },
        replacement: { city: "filled" },
        locks: true,
        stored: [null, { city: "kept" }],
        expected: [{ city: "filled" }, { city: "kept" }],
      },
      {
        name: "a decimal array that becomes required under another scale",
        before: { type: "decimal", array: true, required: false, scale: 2 },
        after: { type: "decimal", array: true, required: true, scale: 4 },
        replacement: ["9.99"],
        locks: true,
        resaves: true,
        stored: [null, ["1.25", "3.00"], []],
        expected: [["9.9900"], ["1.2500", "3.0000"], []],
      },
    ])(
      "migrates $name without a condition on the field",
      async ({ before, after, replacement, locks, resaves = false, stored, expected }) => {
        const snapshot = createTestSnapshot({
          Task: { name: "Task", pluralForm: "Tasks", fields: { value: before } },
        });
        const diff = createMockMigrationDiff({
          changes: [
            { kind: "field_modified", tableName: "Task", fieldName: "value", before, after },
          ],
          hasBreakingChanges: true,
          requiresMigrationScript: true,
        });
        const result = await generateDiffFiles(diff, tmpDir, 1, snapshot);
        const source = await fs.readFile(result.migrateFilePath!, "utf8");
        expect(source).not.toContain('.where("value"');
        const scan = `
        .select(["id", "value"])
        .orderBy("id", "asc")
        .limit(100)${locks ? "\n        .forUpdate()" : ""};`;
        expect(source.split(scan)).toHaveLength(source.split("let lastId").length);
        expect(source.includes(".set({ value: row.value })")).toBe(resaves);
        expect(countUnresolvedTodos(source, "migrate.ts")).toBe(1);
        await fs.writeFile(
          result.migrateFilePath!,
          replaceTodoCalls(source, JSON.stringify(replacement)),
        );
        const { steps } = await importTypeScriptFile(result.migrateFilePath!);
        const { pgliteSchema } = await importTypeScriptFile(result.pgliteSchemaFilePath!);
        const pglite = new PGlite();
        const db = createKyselyPGlite<{ Task: { id: string; value: unknown } }>(pglite);
        try {
          await pglite.exec(pgliteSchema.tailordb);
          await db
            .insertInto("Task")
            .values(
              stored.map((value, index) => ({
                id: `00000000-0000-0000-0000-00000000000${index}`,
                value,
              })),
            )
            .execute();
          await runMigrationSteps(steps, { transaction: (run) => db.transaction().execute(run) });
          const rows = await db.selectFrom("Task").select("value").orderBy("id").execute();
          expect(rows.map((row) => row.value)).toEqual(expected);
        } finally {
          await db.destroy();
        }
        expect(getTypeScriptDiagnostics(result.migrateFilePath!)).toEqual([]);
      },
      30_000,
    );

    test("leaves the replacement of removed enum values to a TODO call when the field also becomes required", async () => {
      const before = {
        type: "enum" as const,
        required: false,
        allowedValues: [{ value: "DRAFT" }, { value: "ACTIVE" }],
      };
      const after = {
        type: "enum" as const,
        required: true,
        allowedValues: [{ value: "ACTIVE" }, { value: "ARCHIVED" }],
      };
      const snapshot = createTestSnapshot({
        Task: { name: "Task", pluralForm: "Tasks", fields: { status: before } },
      });
      const diff = createMockMigrationDiff({
        changes: [
          { kind: "field_modified", tableName: "Task", fieldName: "status", before, after },
        ],
        hasBreakingChanges: true,
        breakingChanges: [
          { tableName: "Task", fieldName: "status", reason: "Enum values removed: DRAFT" },
        ],
        requiresMigrationScript: true,
      });

      const result = await generateDiffFiles(diff, tmpDir, 1, snapshot);
      const scriptContent = await fs.readFile(result.migrateFilePath!, "utf-8");

      expect(scriptContent).toContain(
        'status: TODO("set the value Task.status takes where it is null"),',
      );
      expect(scriptContent).toContain(
        '.set({ status: TODO("choose the Task.status value that replaces DRAFT (ACTIVE, ARCHIVED)") })',
      );
      expect(countUnresolvedTodos(scriptContent, "migrate.ts")).toBe(2);
      expect(getTypeScriptDiagnostics(result.migrateFilePath!)).toEqual([]);
    }, 15_000);

    test("leaves the replacement of removed values to a TODO call when an emptied enum also becomes optional", async () => {
      const before = { type: "enum" as const, required: true, allowedValues: [{ value: "A" }] };
      const after = { type: "enum" as const, required: false };
      const snapshot = createTestSnapshot({
        Task: { name: "Task", pluralForm: "Tasks", fields: { kind: before } },
      });
      const diff = createMockMigrationDiff({
        changes: [{ kind: "field_modified", tableName: "Task", fieldName: "kind", before, after }],
        hasBreakingChanges: true,
        breakingChanges: [
          { tableName: "Task", fieldName: "kind", reason: "Enum values removed: A" },
        ],
        requiresMigrationScript: true,
      });

      const result = await generateDiffFiles(diff, tmpDir, 1, snapshot);
      const scriptContent = await fs.readFile(result.migrateFilePath!, "utf-8");

      expect(scriptContent).toContain(
        '.set({ kind: TODO("choose the Task.kind value that replaces A") })',
      );
      expect(scriptContent).not.toContain("NEW_VALUE");
      expect(getTypeScriptDiagnostics(result.migrateFilePath!)).toEqual([]);
    }, 15_000);

    describe("expand conversion script for a single value becoming an array", () => {
      async function generateExpand(before: SnapshotFieldConfig, after: SnapshotFieldConfig) {
        const plan: ExpandContractPlan = {
          tableName: "Item",
          fieldName: "value",
          tempFieldName: "valueMigrate",
          before,
          after,
        };
        const snapshot = createTestSnapshot({
          Item: { name: "Item", pluralForm: "Items", fields: { value: before } },
        });
        // The temporary field is optional until the rename migration, as in
        // the intermediate snapshot generate writes.
        const tempField = { ...after, required: false, unique: false };
        const diff = createMockMigrationDiff({
          changes: [
            { kind: "field_added", tableName: "Item", fieldName: "valueMigrate", after: tempField },
            { kind: "field_removed", tableName: "Item", fieldName: "value", before },
          ],
          requiresMigrationScript: true,
        });
        return generateDiffFiles(diff, tmpDir, 1, snapshot, undefined, [plan]);
      }

      test.each([
        ["integer", { type: "integer", required: true }],
        ["string", { type: "string", required: false }],
        ["datetime", { type: "datetime", required: true }],
        ["decimal", { type: "decimal", required: true, scale: 2 }],
        ["enum", { type: "enum", required: true, allowedValues: [{ value: "A" }, { value: "B" }] }],
      ] satisfies [string, SnapshotFieldConfig][])(
        "typechecks the generated %s conversion without edits",
        async (_name, before) => {
          const result = await generateExpand(before, { ...before, array: true });

          expect(getTypeScriptDiagnostics(result.migrateFilePath!)).toEqual([]);
        },
        15_000,
      );

      test("typechecks once the element conversion is filled in", async () => {
        const result = await generateExpand(
          { type: "integer", required: true },
          { type: "string", required: true, array: true },
        );
        const scriptContent = await fs.readFile(result.migrateFilePath!, "utf-8");

        expect(countUnresolvedTodos(scriptContent, "migrate.ts")).toBe(1);
        expect(getTypeScriptDiagnostics(result.migrateFilePath!)).toEqual([]);

        await fs.writeFile(
          result.migrateFilePath!,
          scriptContent.replace(
            /const convertedValue = TODO\("[^"]*"\);/,
            "const convertedValue = String(row.value);",
          ),
        );
        expect(getTypeScriptDiagnostics(result.migrateFilePath!)).toEqual([]);
      }, 15_000);
    });

    test("should throw error if diff file already exists", async () => {
      const diff = createMockMigrationDiff();

      await generateDiffFiles(diff, tmpDir, 1, previousSnapshot);

      await expect(generateDiffFiles(diff, tmpDir, 1, previousSnapshot)).rejects.toThrow(
        /Migration file already exists/,
      );
    });

    test("should throw error if migrate file already exists for breaking changes", async () => {
      const diff = createMockMigrationDiff({
        changes: [
          {
            kind: "field_added",
            tableName: "User",
            fieldName: "email",
            after: { type: "string", required: true },
          },
        ],
        hasBreakingChanges: true,
        breakingChanges: [
          { tableName: "User", fieldName: "email", reason: "Required field added" },
        ],
        requiresMigrationScript: true,
      });

      await writeExistingMigrateFile(1);

      await expect(generateDiffFiles(diff, tmpDir, 1, previousSnapshot)).rejects.toThrow(
        /Migration file already exists/,
      );
    });
  });

  describe("generateMigrationPgliteTestScript", () => {
    test("wires PGlite, the generated schema, and the staging type together", () => {
      const script = generateMigrationPgliteTestScript(createMockMigrationDiff());

      expect(script).toContain('import { PGlite } from "@electric-sql/pglite"');
      expect(script).toContain(
        'import { applyDateRepresentation, createKyselyPGlite, prepareFixtures, type Unmigrated } from "@tailor-platform/sdk/vitest"',
      );
      expect(script).toContain('import type { Database } from "./db"');
      expect(script).toContain('import { pgliteSchema } from "./db.pglite"');
      expect(script).toContain('const { main } = await import("./migrate");');
      expect(script).toContain("pglite.exec(pgliteSchema.tailordb)");
      expect(script).toContain("}, 60_000);");
      expect(script).toContain(
        "await expect(db.transaction().execute((trx) => main(trx))).resolves.toBeUndefined()",
      );
      expect(script).toContain('describe("tailordb migration (PGlite)"');
    });

    test.each(["main", "steps"] as const)(
      "prepares the records with relations unchecked before the %s script runs against checked ones",
      (scriptKind) => {
        const script = generateMigrationPgliteTestScript(createMockMigrationDiff(), scriptKind);
        const prepare = script.indexOf("await prepareFixtures(pglite, async () => {");
        const run = script.indexOf(scriptKind === "main" ? "main(trx)" : "runMigrationSteps(steps");

        expect(script).toContain("prepareFixtures");
        expect(script).toMatch(
          /import \{[^}]*\bprepareFixtures\b[^}]*\} from "@tailor-platform\/sdk\/vitest"/,
        );
        expect(prepare).toBeGreaterThan(-1);
        expect(run).toBeGreaterThan(prepare);
        expect(script).not.toContain("session_replication_role");
      },
    );

    test("reads Temporal values from PGlite for a migration recorded as temporal", () => {
      const script = generateMigrationPgliteTestScript(createMockMigrationDiff({ temporal: true }));

      expect(script).toContain(
        "const db = createKyselyPGlite<Unmigrated<Database>>(pglite, { temporal: true });",
      );
      expect(script).toContain("tailor-runtime");
    });

    test("reads Decimal values from PGlite for a migration recorded as decimal", () => {
      const script = generateMigrationPgliteTestScript(createMockMigrationDiff({ decimal: true }));

      expect(script).toContain('import { Decimal } from "@tailor-platform/sdk/runtime";');
      expect(script).toContain(
        "const db = createKyselyPGlite<Unmigrated<Database>>(pglite, { decimal: Decimal });",
      );
    });

    test("passes temporal and decimal together for a migration recorded as both", () => {
      const script = generateMigrationPgliteTestScript(
        createMockMigrationDiff({ temporal: true, decimal: true }),
      );

      expect(script).toContain(
        "createKyselyPGlite<Unmigrated<Database>>(pglite, { temporal: true, decimal: Decimal });",
      );
    });

    test("imports no Decimal for a migration that is not recorded as decimal", () => {
      expect(generateMigrationPgliteTestScript(createMockMigrationDiff())).not.toContain("Decimal");
    });

    test("applies the recorded date representation before running a temporal-default migration", () => {
      const script = generateMigrationPgliteTestScript(
        createMockMigrationDiff({ dateRepresentation: "temporal" }),
      );

      expect(script).toContain(
        'import { applyDateRepresentation, createKyselyPGlite, prepareFixtures, type Unmigrated } from "@tailor-platform/sdk/vitest"',
      );
      expect(script).toContain('applyDateRepresentation("temporal")');
      expect(script).toContain("tailor-runtime");
      expect(script).toContain('const { main } = await import("./migrate");');
    });

    test("pins a date-default migration without requiring the tailor-runtime environment", () => {
      const script = generateMigrationPgliteTestScript(
        createMockMigrationDiff({ dateRepresentation: "date" }),
      );

      expect(script).toContain('applyDateRepresentation("date")');
      expect(script).not.toContain("tailor-runtime");
    });

    test("pins string values for a migration without a recorded default", () => {
      const script = generateMigrationPgliteTestScript(createMockMigrationDiff());

      expect(script).toContain('applyDateRepresentation("string")');
      expect(script).not.toContain("tailor-runtime");
    });

    test("reads Date values from PGlite for a migration without a temporal record", () => {
      const script = generateMigrationPgliteTestScript(createMockMigrationDiff());

      expect(script).toContain("const db = createKyselyPGlite<Unmigrated<Database>>(pglite);");
      expect(script).not.toContain("tailor-runtime");
    });

    test("quotes a namespace that is not an identifier", () => {
      const script = generateMigrationPgliteTestScript(
        createMockMigrationDiff({ namespace: "main-db" }),
      );

      expect(script).toContain('pglite.exec(pgliteSchema["main-db"])');
    });
  });

  describe("generateMigrationTestScript", () => {
    test("applies the recorded date representation before running a temporal-default migration", () => {
      const script = generateMigrationTestScript(
        createMockMigrationDiff({ dateRepresentation: "temporal" }),
      );

      expect(script).toContain(
        'import { applyDateRepresentation, createKyselyMock } from "@tailor-platform/sdk/vitest"',
      );
      expect(script).toContain('import { afterAll, describe, expect, test } from "vitest"');
      expect(script).toContain('applyDateRepresentation("temporal")');
      expect(script).toContain("tailor-runtime");
      expect(script).toContain('const { main } = await import("./migrate");');
      expect(script).not.toContain('import { main } from "./migrate";');
      expect(script.indexOf("applyDateRepresentation(")).toBeLessThan(
        script.indexOf('await import("./migrate")'),
      );
    });

    test("pins string values for a migration without a recorded default", () => {
      const script = generateMigrationTestScript(createMockMigrationDiff());

      expect(script).toContain('applyDateRepresentation("string")');
      expect(script).toContain("records no defaultDateRepresentation");
      expect(script).toContain('const { main } = await import("./migrate");');
      expect(script).not.toContain("tailor-runtime");
    });

    test("should generate a test scaffold wired to the mock and generated types", () => {
      const script = generateMigrationTestScript(createMockMigrationDiff());

      expect(script).toContain(
        'import { applyDateRepresentation, createKyselyMock } from "@tailor-platform/sdk/vitest"',
      );
      expect(script).toContain('import { afterAll, describe, expect, test } from "vitest"');
      expect(script).toContain('import type { Database } from "./db"');
      expect(script).toContain('const { main } = await import("./migrate");');
      expect(script).toContain("createKyselyMock<Database>()");
      expect(script).toContain("mock.withTx((trx) => main(trx))");
    });

    test("should snapshot both SQL and bind parameters by default", () => {
      const script = generateMigrationTestScript(createMockMigrationDiff());

      expect(script).toContain("sql: query.sql");
      expect(script).toContain("parameters: query.parameters");
    });

    test("should include the namespace in the suite name", () => {
      const script = generateMigrationTestScript(
        createMockMigrationDiff({ namespace: "analyticsdb" }),
      );

      expect(script).toContain('describe("analyticsdb migration"');
    });

    test("should escape the namespace in the suite name", () => {
      const script = generateMigrationTestScript(createMockMigrationDiff({ namespace: 'we"ird' }));

      expect(script).toContain('describe("we\\"ird migration"');
    });
  });
});
