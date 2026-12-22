import * as fs from "node:fs";
import { runCommand } from "@politty/zod";
import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { afterEach, assert, beforeEach, describe, expect, expectTypeOf, test, vi } from "vitest";
import { configOf } from "#/cli/config/config-file";
import { loadConfigFile } from "#/cli/config/config-loader";
import { errorToJson } from "#/cli/errors/error-json";
import { isCLIError } from "#/cli/errors/errors";
import { reportWarning } from "#/cli/errors/warnings";
import {
  analyzeMigrationScriptSource,
  countUnresolvedTodos,
} from "#/cli/tailordb/migrate/script-form";
import {
  getNextMigrationNumber,
  loadDiff,
  reconstructSnapshotFromMigrations,
} from "#/cli/tailordb/migrate/snapshot";
import {
  parsedType,
  snapshotType,
  writeInitialSchema,
} from "#/cli/tailordb/migrate/test-helpers/schema-fixtures";
import { captureStderr, captureStdout } from "#/cli/test-helpers/capture-output";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { tailorArgv } from "#/cli/test-helpers/process-argv";
import { openInConfiguredEditor } from "#/cli/ui/editor";
import { CIPromptError } from "#/cli/ui/logger";
import { canPrompt, prompt } from "#/cli/ui/prompt";
import { kyselyTypePlugin } from "#/plugin/builtin/kysely-type/index";
import { generate, generateCommand } from "./generate";
import type { MigrateGenerateProgressEvent, MigrateGenerateResult } from "#/cli/lib";
import type { MigrationDiff } from "#/cli/tailordb/migrate/diff-calculator";
import type * as SnapshotModule from "#/cli/tailordb/migrate/snapshot";
import type * as EditorModule from "#/cli/ui/editor";

interface TestNamespace {
  namespace: string;
  migrationsDir: string;
  localTypes: Record<string, unknown>;
  loadError?: Error;
  noService?: boolean;
}

const state = vi.hoisted(() => ({
  namespaces: [] as TestNamespace[],
}));

vi.mock("#/cli/config/config-loader", () => ({
  loadConfigFile: vi.fn(),
}));

vi.mock("#/cli/ui/prompt", () => ({
  canPrompt: vi.fn(),
  prompt: { confirm: vi.fn(), select: vi.fn(), text: vi.fn() },
}));

vi.mock("#/cli/ui/editor", async (importOriginal) => {
  const actual = await importOriginal<typeof EditorModule>();
  return { ...actual, openInConfiguredEditor: vi.fn(actual.openInConfiguredEditor) };
});

// A real history reaching 9999 takes too long to write in a unit test.
vi.mock("#/cli/tailordb/migrate/snapshot", async (importOriginal) => {
  const actual = await importOriginal<typeof SnapshotModule>();
  return { ...actual, getNextMigrationNumber: vi.fn(actual.getNextMigrationNumber) };
});

vi.mock("#/cli/services/application", () => ({
  defineApplication: vi.fn(() => ({
    tailorDBServices: state.namespaces
      .filter((entry) => !entry.noService)
      .map((entry) => ({
        namespace: entry.namespace,
        config: {},
        typeSourceInfo: {},
        loadTypes: entry.loadError
          ? vi.fn().mockRejectedValue(entry.loadError)
          : vi.fn().mockResolvedValue(undefined),
        processNamespacePlugins: vi.fn().mockResolvedValue(undefined),
        get types() {
          return entry.localTypes;
        },
      })),
  })),
}));

function addNamespace(
  tmpDir: string,
  namespace: string,
  tableName: string,
  localType: ReturnType<typeof parsedType>,
): TestNamespace {
  const migrationsDir = path.join(tmpDir, namespace);
  writeInitialSchema(migrationsDir, { [tableName]: snapshotType(tableName) });
  const entry = { namespace, migrationsDir, localTypes: { [tableName]: localType } };
  state.namespaces.push(entry);
  return entry;
}

function renamedType(tableName: string, fieldName: string): ReturnType<typeof parsedType> {
  const type = parsedType(tableName);
  type.fields[fieldName] = type.fields.name!;
  delete type.fields.name;
  return type;
}

let tmpDir: string;

async function loadTestConfig(): ReturnType<typeof loadConfigFile> {
  return {
    kind: "config",
    config: {
      path: path.join(tmpDir, "tailor.config.ts"),
      db: Object.fromEntries(
        state.namespaces.map(({ namespace, migrationsDir }) => [
          namespace,
          { migration: { directory: migrationsDir } },
        ]),
      ),
    },
    plugins: [],
  } as unknown as Awaited<ReturnType<typeof loadConfigFile>>;
}

function enableRuntimeModes(): Partial<MigrationDiff> {
  vi.mocked(loadConfigFile).mockImplementation(async () => {
    const loaded = await loadTestConfig();
    Object.assign(configOf(loaded), { defaultDateRepresentation: "temporal" });
    return Object.assign(loaded, {
      plugins: [kyselyTypePlugin({ contentMapper: true, temporal: true, decimal: true })],
    });
  });
  return { temporal: true, decimal: true, dateRepresentation: "temporal" };
}

beforeEach(() => {
  vi.stubEnv("TAILOR_CONFIG_PATH", undefined);
  // A configured editor would be spawned after a migrate.ts is scaffolded
  // and block the test run.
  vi.stubEnv("EDITOR", undefined);
  vi.stubEnv("VISUAL", undefined);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  tmpDir = tempDirForTest("tailordb-migration-generate-test-");
  state.namespaces = [];
  vi.mocked(loadConfigFile).mockImplementation(loadTestConfig);
  vi.mocked(canPrompt).mockReturnValue(false);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("tailordb migration generate with warning-tier changes", () => {
  beforeEach(() => {
    const userWithoutName = parsedType("User");
    delete userWithoutName.fields.name;
    addNamespace(tmpDir, "tailordb", "User", userWithoutName);
    vi.mocked(canPrompt).mockReturnValue(true);
  });

  function generatedDiffPath(): string {
    return path.join(state.namespaces[0]!.migrationsDir, "0001", "diff.json");
  }

  test("records an acknowledgment when the user confirms and enters a reason", async () => {
    vi.mocked(prompt.confirm).mockResolvedValue(true);
    vi.mocked(prompt.text).mockResolvedValue("user emails are no longer needed");

    const result = await runCommand(generateCommand, []);

    expect(result.success).toBe(true);
    const diff = loadDiff(generatedDiffPath());
    expect(diff.scriptSkipped?.reason).toBe("user emails are no longer needed");
  });

  test("leaves the migration unacknowledged when the user declines", async () => {
    using stderr = captureStderr();
    vi.mocked(prompt.confirm).mockResolvedValue(false);

    const result = await runCommand(generateCommand, []);

    expect(result.success).toBe(true);
    expect(loadDiff(generatedDiffPath()).scriptSkipped).toBeUndefined();
    expect(prompt.text).not.toHaveBeenCalled();
    expect(stderr.output).toContain("--no-script --reason '<reason>'");
    expect(stderr.output).not.toContain("Skipped:");
  });

  test("includes the active --config in the follow-up commands", async () => {
    using stderr = captureStderr();
    vi.mocked(prompt.confirm).mockResolvedValue(false);

    const result = await runCommand(generateCommand, ["--config", "custom.config.ts"]);

    expect(result.success).toBe(true);
    expect(stderr.output).toContain(
      "tailor tailordb migration script 0001 --namespace tailordb --config=custom.config.ts --no-script --reason '<reason>'",
    );
  });

  test("does not prompt with --yes", async () => {
    using stderr = captureStderr();

    const result = await runCommand(generateCommand, ["--yes"]);

    expect(result.success).toBe(true);
    expect(prompt.confirm).not.toHaveBeenCalled();
    expect(loadDiff(generatedDiffPath()).scriptSkipped).toBeUndefined();
    expect(stderr.output).toContain("--no-script --reason '<reason>'");
  });

  test("does not prompt when interactive input is unavailable", async () => {
    vi.mocked(canPrompt).mockReturnValue(false);

    const result = await runCommand(generateCommand, []);

    expect(result.success).toBe(true);
    expect(prompt.confirm).not.toHaveBeenCalled();
    expect(loadDiff(generatedDiffPath()).scriptSkipped).toBeUndefined();
  });
});

describe("tailordb migration generate field rename preflight", () => {
  test("reports every unresolved namespace and writes no migration", async () => {
    const first = addNamespace(tmpDir, "tailordb", "User", renamedType("User", "displayName"));
    const second = addNamespace(tmpDir, "analyticsdb", "User", renamedType("User", "displayName"));

    const result = await runCommand(generateCommand, ["--yes"]);

    expect(result.success).toBe(false);
    expect(String(result.error)).toContain("Possible rename(s) detected");
    expect(String(result.error)).toContain("namespace: tailordb");
    expect(String(result.error)).toContain("namespace: analyticsdb");
    expect(result.error).toMatchObject({
      suggestion:
        'Re-run with --rename "Table.oldField:newField" (field), "OldTable:NewTable" (table), or "Table.field.oldMember:newMember" (nested member) to record a rename and scaffold a data copy script, or --drop "Table.field", "Table", or "Table.field.member" to confirm the removal.',
    });
    expect(fs.existsSync(path.join(first.migrationsDir, "0001"))).toBe(false);
    expect(fs.existsSync(path.join(second.migrationsDir, "0001"))).toBe(false);
  });

  test("rejects conflicting rename and drop flags before writing", async () => {
    const entry = addNamespace(tmpDir, "tailordb", "User", renamedType("User", "displayName"));

    const result = await runCommand(generateCommand, [
      "--yes",
      "--rename",
      "User.name:displayName",
      "--drop",
      "User.name",
    ]);

    expect(result.success).toBe(false);
    expect(String(result.error)).toContain(
      "`renames` / `--rename` and `drops` / `--drop` conflict for: User.name",
    );
    expect(fs.existsSync(path.join(entry.migrationsDir, "0001"))).toBe(false);
  });

  test.each([
    { flag: "--rename", value: "User.name", format: '"Table.oldField:newField"' },
    { flag: "--rename", value: "User:User", format: "old and new table names are identical" },
    { flag: "--drop", value: "User.", format: '"Table.field"' },
    { flag: "--expand-contract", value: "User", format: '"Table.field"' },
  ])("rejects the malformed $flag $value before writing", async ({ flag, value, format }) => {
    const entry = addNamespace(tmpDir, "tailordb", "User", renamedType("User", "displayName"));

    const result = await runCommand(generateCommand, ["--yes", flag, value]);

    expect(result.error).toMatchObject({
      code: expect.stringMatching(/^MIGRATION_(RENAME|DROP|EXPAND_CONTRACT)_FLAG_INVALID$/),
      message: expect.stringMatching(new RegExp(`^Invalid ${flag} value "${value}"`)),
    });
    expect((result.error as Error).message).toContain(format);
    expect(fs.existsSync(path.join(entry.migrationsDir, "0001"))).toBe(false);
  });

  test("rejects an unmatched drop flag before writing", async () => {
    const entry = addNamespace(tmpDir, "tailordb", "User", parsedType("User"));

    const result = await runCommand(generateCommand, ["--yes", "--drop", "User.missing"]);

    expect(result.success).toBe(false);
    expect(String(result.error)).toContain(
      "`drops` / `--drop` does not match a removed field: User.missing",
    );
    expect(fs.existsSync(path.join(entry.migrationsDir, "0001"))).toBe(false);
  });

  test("rejects rename and drop flags with init before deleting the baseline", async () => {
    const entry = addNamespace(tmpDir, "tailordb", "User", parsedType("User"));
    const baselinePath = path.join(entry.migrationsDir, "0000", "schema.json");

    const result = await runCommand(generateCommand, ["--yes", "--init", "--drop", "User.name"]);

    expect(result.success).toBe(false);
    expect(String(result.error)).toContain("cannot be used together with `init` / `--init`");
    expect(fs.existsSync(baselinePath)).toBe(true);
  });

  test("fails before writing when two namespaces share one migration directory", async () => {
    const entry = addNamespace(tmpDir, "tailordb", "User", parsedType("User"));
    state.namespaces.push({
      namespace: "analyticsdb",
      migrationsDir: entry.migrationsDir,
      localTypes: { Account: parsedType("Account") },
    });

    const schemaPath = path.join(entry.migrationsDir, "0000", "schema.json");
    const before = fs.readFileSync(schemaPath, "utf8");

    const result = await runCommand(generateCommand, ["--yes", "--init"]);

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ code: "MIGRATION_DIRECTORY_CONFLICT" });
    expect(fs.readFileSync(schemaPath, "utf8")).toBe(before);
    expect(fs.readdirSync(entry.migrationsDir)).toEqual(["0000"]);
  });

  test("resolves a rename and a drop across namespaces in one run", async () => {
    const renamed = addNamespace(tmpDir, "tailordb", "User", renamedType("User", "displayName"));
    const accountWithoutName = parsedType("Account");
    delete accountWithoutName.fields.name;
    const dropped = addNamespace(tmpDir, "analyticsdb", "Account", accountWithoutName);

    const result = await runCommand(generateCommand, [
      "--yes",
      "--rename",
      "User.name:displayName",
      "--drop",
      "Account.name",
    ]);

    expect(result.success).toBe(true);
    expect(loadDiff(path.join(renamed.migrationsDir, "0001", "diff.json")).changes).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: "field_renamed" })]),
    );
    expect(loadDiff(path.join(dropped.migrationsDir, "0001", "diff.json")).changes).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: "field_removed" })]),
    );
  });
});

describe("tailordb migration generate with an unsupported field type change", () => {
  function retypedType(tableName: string, type: string): ReturnType<typeof parsedType> {
    const parsed = parsedType(tableName);
    const field = parsed.fields.name!;
    parsed.fields.name = { ...field, config: { ...field.config, type } };
    return parsed;
  }

  test("still fails with the manual guidance when the conversion is not requested", async () => {
    const ns = addNamespace(tmpDir, "tailordb", "User", retypedType("User", "integer"));

    const result = await runCommand(generateCommand, ["--yes"]);

    expect(result.success).toBe(false);
    expect(String(result.error)).toContain("Unsupported schema changes detected");
    expect(fs.existsSync(path.join(ns.migrationsDir, "0001"))).toBe(false);
  });

  test.each([
    { name: "a type change", localType: () => retypedType("User", "integer") },
    {
      name: "a single value becoming an array",
      localType: () => {
        const parsed = parsedType("User");
        parsed.fields.name!.config.array = true;
        return parsed;
      },
    },
    {
      name: "both a type and an array-ness change",
      localType: () => {
        const retyped = retypedType("User", "integer");
        retyped.fields.name!.config.array = true;
        return retyped;
      },
    },
  ])("names the flag that would convert the field once for $name", async ({ localType }) => {
    using stderr = captureStderr();
    addNamespace(tmpDir, "tailordb", "User", localType());

    const result = await runCommand(generateCommand, ["--yes"]);

    assert(isCLIError(result.error));
    const printed = `${stderr.output}${result.error.format()}`;
    expect(printed.match(/--expand-contract/g)).toHaveLength(1);
    expect(result.error.suggestion).toBe(
      "Convert User.name through a temporary field with `expandContracts` / `--expand-contract`.",
    );
  });

  test("writes a conversion migration and a rename migration with the configured runtime modes when requested", async () => {
    const ns = addNamespace(tmpDir, "tailordb", "User", retypedType("User", "integer"));
    const modes = enableRuntimeModes();

    const result = await runCommand(generateCommand, ["--yes", "--expand-contract", "User.name"]);

    expect(result.success).toBe(true);
    for (const number of ["0001", "0002"]) {
      expect(loadDiff(path.join(ns.migrationsDir, number, "diff.json"))).toMatchObject(modes);
    }
    expect(loadDiff(path.join(ns.migrationsDir, "0001", "diff.json")).changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "field_added", fieldName: "nameMigrate" }),
        expect.objectContaining({ kind: "field_removed", fieldName: "name" }),
      ]),
    );
    expect(loadDiff(path.join(ns.migrationsDir, "0002", "diff.json")).changes).toEqual([
      expect.objectContaining({
        kind: "field_renamed",
        fieldName: "name",
        previousFieldName: "nameMigrate",
      }),
    ]);
  });

  test("scaffolds the conversion script as steps by default", async () => {
    const ns = addNamespace(tmpDir, "tailordb", "User", retypedType("User", "integer"));

    const result = await runCommand(generateCommand, ["--yes", "--expand-contract", "User.name"]);

    expect(result.success).toBe(true);
    const scriptPath = path.join(ns.migrationsDir, "0001", "migrate.ts");
    expect(
      analyzeMigrationScriptSource(fs.readFileSync(scriptPath, "utf-8"), scriptPath).kind,
    ).toBe("steps");
  });

  test("converts a single value into an array through the same pair", async () => {
    const parsed = parsedType("User");
    const field = parsed.fields.name!;
    parsed.fields.name = { ...field, config: { ...field.config, array: true } };
    const ns = addNamespace(tmpDir, "tailordb", "User", parsed);

    const result = await runCommand(generateCommand, ["--yes", "--expand-contract", "User.name"]);

    expect(result.success).toBe(true);
    const expandScript = fs.readFileSync(path.join(ns.migrationsDir, "0001", "migrate.ts"), "utf8");
    expect(expandScript).toContain("const convertedValue = [sourceValue];");
    expect(countUnresolvedTodos(expandScript, "migrate.ts")).toBe(0);
    const replayed = reconstructSnapshotFromMigrations(ns.migrationsDir);
    expect(replayed?.tables.User?.fields.name).toEqual(
      expect.objectContaining({ type: "string", array: true }),
    );
    expect(replayed?.tables.User?.fields.nameMigrate).toBeUndefined();
  });

  test("scaffolds the rename that finishes a conversion without anything left to decide", async () => {
    const parsed = parsedType("User");
    const field = parsed.fields.name!;
    parsed.fields.name = { ...field, config: { ...field.config, array: true } };
    const ns = addNamespace(tmpDir, "tailordb", "User", parsed);

    const result = await runCommand(generateCommand, ["--yes", "--expand-contract", "User.name"]);

    expect(result.success).toBe(true);
    const contractScript = fs.readFileSync(
      path.join(ns.migrationsDir, "0002", "migrate.ts"),
      "utf8",
    );
    expect(contractScript).toContain('eb.ref("nameMigrate")');
    expect(countUnresolvedTodos(contractScript, "migrate.ts")).toBe(0);
  });

  test("offers the conversion interactively for a single value becoming an array", async () => {
    const parsed = parsedType("User");
    const field = parsed.fields.name!;
    parsed.fields.name = { ...field, config: { ...field.config, array: true } };
    const ns = addNamespace(tmpDir, "tailordb", "User", parsed);
    vi.mocked(canPrompt).mockReturnValue(true);
    vi.mocked(prompt.confirm).mockResolvedValue(true);

    const result = await runCommand(generateCommand, []);

    expect(result.success).toBe(true);
    expect(fs.existsSync(path.join(ns.migrationsDir, "0002"))).toBe(true);
  });

  test("describes the array shape when asking about the conversion", async () => {
    using stderr = captureStderr();
    const parsed = parsedType("User");
    const field = parsed.fields.name!;
    parsed.fields.name = { ...field, config: { ...field.config, array: true } };
    addNamespace(tmpDir, "tailordb", "User", parsed);
    vi.mocked(canPrompt).mockReturnValue(true);
    vi.mocked(prompt.confirm).mockResolvedValue(false);

    await runCommand(generateCommand, []);

    expect(stderr.output).toContain(
      "User.name changes from string to string[], which cannot be applied in one step.",
    );
  });

  test("scaffolds a conversion script for the first migration only", async () => {
    const ns = addNamespace(tmpDir, "tailordb", "User", retypedType("User", "integer"));

    await runCommand(generateCommand, ["--yes", "--expand-contract", "User.name"]);

    const expandScript = fs.readFileSync(path.join(ns.migrationsDir, "0001", "migrate.ts"), "utf8");
    const contractScript = fs.readFileSync(
      path.join(ns.migrationsDir, "0002", "migrate.ts"),
      "utf8",
    );
    expect(expandScript).toContain("convertedValue");
    expect(contractScript).not.toContain("convertedValue");
  });

  test("replays both migrations back to the declared schema", async () => {
    const ns = addNamespace(tmpDir, "tailordb", "User", retypedType("User", "integer"));

    await runCommand(generateCommand, ["--yes", "--expand-contract", "User.name"]);

    const replayed = reconstructSnapshotFromMigrations(ns.migrationsDir);
    expect(replayed?.tables.User?.fields.name?.type).toBe("integer");
    expect(replayed?.tables.User?.fields.nameMigrate).toBeUndefined();
  });

  test("keeps an unrelated change out of the conversion migration", async () => {
    const withExtra = retypedType("User", "integer");
    withExtra.fields.nickname = {
      name: "nickname",
      config: { type: "string", required: false },
    };
    const ns = addNamespace(tmpDir, "tailordb", "User", withExtra);

    await runCommand(generateCommand, ["--yes", "--expand-contract", "User.name"]);

    const expand = loadDiff(path.join(ns.migrationsDir, "0001", "diff.json"));
    const contract = loadDiff(path.join(ns.migrationsDir, "0002", "diff.json"));
    const added = (diff: typeof expand) =>
      diff.changes.filter((change) => change.kind === "field_added").map((c) => c.fieldName);

    expect(added(expand)).toEqual(["nameMigrate"]);
    expect(added(contract)).toContain("nickname");
  });

  test("converts only the namespace whose field changed", async () => {
    const converted = addNamespace(tmpDir, "tailordb", "User", retypedType("User", "integer"));
    const untouched = addNamespace(tmpDir, "analyticsdb", "User", parsedType("User"));

    const result = await runCommand(generateCommand, ["--yes", "--expand-contract", "User.name"]);

    expect(result.success).toBe(true);
    expect(fs.existsSync(path.join(converted.migrationsDir, "0002"))).toBe(true);
    expect(fs.existsSync(path.join(untouched.migrationsDir, "0001"))).toBe(false);
  });

  test("rejects a flag that names a field whose type did not change", async () => {
    const ns = addNamespace(tmpDir, "tailordb", "User", retypedType("User", "integer"));

    const result = await runCommand(generateCommand, [
      "--yes",
      "--expand-contract",
      "User.missing",
    ]);

    expect(result.success).toBe(false);
    expect(String(result.error)).toContain(
      "`expandContracts` / `--expand-contract` does not match",
    );
    expect(fs.existsSync(path.join(ns.migrationsDir, "0001"))).toBe(false);
  });

  test("rejects an ineligible field with its reason before writing", async () => {
    const retyped = retypedType("User", "integer");
    retyped.fields.name!.config.unique = true;
    const ns = addNamespace(tmpDir, "tailordb", "User", retyped);

    const result = await runCommand(generateCommand, ["--yes", "--expand-contract", "User.name"]);

    expect(result.success).toBe(false);
    expect(String(result.error)).toContain(
      "`expandContracts` / `--expand-contract` cannot convert User.name (namespace: tailordb): the field is unique",
    );
    expect(String(result.error)).not.toContain("Unsupported schema changes detected");
    expect(fs.existsSync(path.join(ns.migrationsDir, "0001"))).toBe(false);
  });

  test("preserves confirmed field and type renames in the contract migration", async () => {
    const migrationsDir = path.join(tmpDir, "tailordb");
    writeInitialSchema(migrationsDir, {
      Account: snapshotType("Account"),
      Product: snapshotType("Product"),
      User: snapshotType("User"),
    });
    state.namespaces.push({
      namespace: "tailordb",
      migrationsDir,
      localTypes: {
        Account: renamedType("Account", "displayName"),
        Person: parsedType("Person"),
        Product: retypedType("Product", "boolean"),
      },
    });

    const result = await runCommand(generateCommand, [
      "--yes",
      "--rename",
      "Account.name:displayName",
      "--rename",
      "User:Person",
      "--expand-contract",
      "Product.name",
    ]);

    expect(result.success).toBe(true);
    expect(loadDiff(path.join(migrationsDir, "0002", "diff.json")).changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "field_renamed",
          tableName: "Account",
          previousFieldName: "name",
          fieldName: "displayName",
        }),
        expect.objectContaining({
          kind: "table_renamed",
          previousTableName: "User",
          tableName: "Person",
        }),
        expect.objectContaining({
          kind: "field_renamed",
          tableName: "Product",
          previousFieldName: "nameMigrate",
          fieldName: "name",
        }),
      ]),
    );
    const contractScript = fs.readFileSync(path.join(migrationsDir, "0002", "migrate.ts"), "utf8");
    expect(contractScript).toContain('.updateTable("Account")');
    expect(contractScript).toContain('displayName: eb.ref("name")');
    expect(contractScript).toContain('.selectFrom("User")');
    expect(contractScript).toContain('.insertInto("Person")');
  });
});

describe("tailordb migration generate nested member rename preflight", () => {
  function nestedType(memberName: string): ReturnType<typeof parsedType> {
    const type = parsedType("User");
    type.fields.address = {
      name: "address",
      config: {
        type: "nested",
        required: false,
        fields: { [memberName]: { type: "string", required: false } },
      },
    };
    return type;
  }

  function addNestedNamespace(namespace: string, localMemberName: string): TestNamespace {
    const migrationsDir = path.join(tmpDir, namespace);
    const baseline = snapshotType("User");
    baseline.fields.address = {
      type: "nested",
      required: false,
      fields: { zip: { type: "string", required: false } },
    };
    writeInitialSchema(migrationsDir, { User: baseline });
    const entry = {
      namespace,
      migrationsDir,
      localTypes: { User: nestedType(localMemberName) },
    };
    state.namespaces.push(entry);
    return entry;
  }

  test("fails on an unresolved nested member rename candidate and writes no migration", async () => {
    const entry = addNestedNamespace("tailordb", "zipCode");

    const result = await runCommand(generateCommand, ["--yes"]);

    expect(result.success).toBe(false);
    expect(String(result.error)).toContain("Possible rename(s) detected");
    expect(String(result.error)).toContain("User.address.zip → zipCode?");
    expect(result.error).toMatchObject({
      code: "MIGRATION_RENAME_UNRESOLVED",
      suggestion: expect.stringContaining('"Table.field.oldMember:newMember"'),
    });
    expect(fs.existsSync(path.join(entry.migrationsDir, "0001"))).toBe(false);
  });

  test("records the rename and scaffolds a copy script with --rename Table.field.old:new", async () => {
    const entry = addNestedNamespace("tailordb", "zipCode");

    const result = await runCommand(generateCommand, [
      "--yes",
      "--rename",
      "User.address.zip:zipCode",
    ]);

    expect(result.success).toBe(true);
    const diff = loadDiff(path.join(entry.migrationsDir, "0001", "diff.json"));
    expect(diff.changes).toEqual([
      expect.objectContaining({
        kind: "field_modified",
        fieldName: "address",
        memberRenames: [{ previousPath: ["zip"], path: ["zipCode"] }],
      }),
    ]);
    expect(diff.requiresMigrationScript).toBe(true);
    expect(diff.warnings).toEqual([]);
    const script = fs.readFileSync(path.join(entry.migrationsDir, "0001", "migrate.ts"), "utf-8");
    expect(script).toContain('renameNestedMember(value, ["zip"], "zipCode")');
  });

  test("scaffolds the copy script as steps by default", async () => {
    const entry = addNestedNamespace("tailordb", "zipCode");

    const result = await runCommand(generateCommand, [
      "--yes",
      "--rename",
      "User.address.zip:zipCode",
    ]);

    expect(result.success).toBe(true);
    const scriptPath = path.join(entry.migrationsDir, "0001", "migrate.ts");
    const script = fs.readFileSync(scriptPath, "utf-8");
    expect(analyzeMigrationScriptSource(script, scriptPath).kind).toBe("steps");
    expect(script).toContain('renameNestedMember(value, ["zip"], "zipCode")');
  });

  test("keeps the removal warning with --drop Table.field.member", async () => {
    const entry = addNestedNamespace("tailordb", "zipCode");

    const result = await runCommand(generateCommand, ["--yes", "--drop", "User.address.zip"]);

    expect(result.success).toBe(true);
    const diff = loadDiff(path.join(entry.migrationsDir, "0001", "diff.json"));
    expect(diff.changes[0]).not.toHaveProperty("memberRenames");
    expect(diff.requiresMigrationScript).toBe(false);
    expect(diff.warnings.map((w) => w.fieldName)).toEqual(["address.zip"]);
  });

  test("confirms the rename interactively", async () => {
    const entry = addNestedNamespace("tailordb", "zipCode");
    vi.mocked(canPrompt).mockReturnValue(true);
    vi.mocked(prompt.confirm).mockResolvedValue(true);

    const result = await runCommand(generateCommand, []);

    expect(result.success).toBe(true);
    expect(prompt.confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining("User.address.zip was removed and zipCode was added"),
      }),
    );
    const diff = loadDiff(path.join(entry.migrationsDir, "0001", "diff.json"));
    expect(diff.changes[0]).toMatchObject({
      memberRenames: [{ previousPath: ["zip"], path: ["zipCode"] }],
    });
  });

  test("rejects conflicting nested rename and drop flags before writing", async () => {
    const entry = addNestedNamespace("tailordb", "zipCode");

    const result = await runCommand(generateCommand, [
      "--yes",
      "--rename",
      "User.address.zip:zipCode",
      "--drop",
      "User.address.zip",
    ]);

    expect(result.success).toBe(false);
    expect(String(result.error)).toContain(
      "`renames` / `--rename` and `drops` / `--drop` conflict for: User.address.zip",
    );
    expect(fs.existsSync(path.join(entry.migrationsDir, "0001"))).toBe(false);
  });

  test("rejects unmatched nested flags before writing", async () => {
    const entry = addNestedNamespace("tailordb", "zipCode");

    const renameResult = await runCommand(generateCommand, [
      "--yes",
      "--rename",
      "User.address.fax:zipCode",
    ]);
    const dropResult = await runCommand(generateCommand, ["--yes", "--drop", "User.address.fax"]);

    expect(String(renameResult.error)).toContain(
      "`renames` / `--rename` does not match a removed + added nested member pair: User.address.fax:zipCode",
    );
    expect(String(dropResult.error)).toContain(
      "`drops` / `--drop` does not match a removed nested member: User.address.fax",
    );
    expect(fs.existsSync(path.join(entry.migrationsDir, "0001"))).toBe(false);
  });
});

describe("tailordb migration generate type rename preflight", () => {
  function addRenamedTypeNamespace(namespace: string): TestNamespace {
    const migrationsDir = path.join(tmpDir, namespace);
    writeInitialSchema(migrationsDir, { User: snapshotType("User") });
    const person = parsedType("Person");
    const entry = { namespace, migrationsDir, localTypes: { Person: person } };
    state.namespaces.push(entry);
    return entry;
  }

  test("fails on an unresolved type rename candidate and writes no migration", async () => {
    const entry = addRenamedTypeNamespace("tailordb");

    const result = await runCommand(generateCommand, ["--yes"]);

    expect(result.success).toBe(false);
    expect(String(result.error)).toContain("Possible rename(s) detected");
    expect(String(result.error)).toContain("- User → Person? (namespace: tailordb)");
    expect(result.error).toMatchObject({
      code: "MIGRATION_RENAME_UNRESOLVED",
      suggestion: expect.stringContaining(
        '--rename "Table.oldField:newField" (field), "OldTable:NewTable" (table)',
      ),
    });
    expect(fs.existsSync(path.join(entry.migrationsDir, "0001"))).toBe(false);
  });

  test("records a type_renamed change and the configured runtime modes with --rename Old:New", async () => {
    const entry = addRenamedTypeNamespace("tailordb");
    const modes = enableRuntimeModes();

    const result = await runCommand(generateCommand, ["--yes", "--rename", "User:Person"]);

    expect(result.success).toBe(true);
    const diff = loadDiff(path.join(entry.migrationsDir, "0001", "diff.json"));
    expect(diff.changes).toEqual([
      expect.objectContaining({
        kind: "table_renamed",
        tableName: "Person",
        previousTableName: "User",
      }),
    ]);
    expect(diff).toMatchObject(modes);
    expect(diff.requiresMigrationScript).toBe(true);
    expect(fs.existsSync(path.join(entry.migrationsDir, "0001", "migrate.ts"))).toBe(true);
    expect(fs.existsSync(path.join(entry.migrationsDir, "0001", "db.ts"))).toBe(true);
    expect(fs.existsSync(path.join(entry.migrationsDir, "0001", "db.pglite.ts"))).toBe(true);
  });

  test("confirms a type removal with --drop Type", async () => {
    const entry = addRenamedTypeNamespace("tailordb");

    const result = await runCommand(generateCommand, ["--yes", "--drop", "User"]);

    expect(result.success).toBe(true);
    const diff = loadDiff(path.join(entry.migrationsDir, "0001", "diff.json"));
    expect(diff.changes.map((c) => c.kind).toSorted()).toEqual(["table_added", "table_removed"]);
    expect(diff.requiresMigrationScript).toBe(false);
  });

  test("rejects conflicting type rename and drop flags before writing", async () => {
    const entry = addRenamedTypeNamespace("tailordb");

    const result = await runCommand(generateCommand, [
      "--yes",
      "--rename",
      "User:Person",
      "--drop",
      "User",
    ]);

    expect(result.success).toBe(false);
    expect(String(result.error)).toContain(
      "`renames` / `--rename` and `drops` / `--drop` conflict for: User",
    );
    expect(fs.existsSync(path.join(entry.migrationsDir, "0001"))).toBe(false);
  });

  test("rejects an unmatched type rename flag before writing", async () => {
    const entry = addRenamedTypeNamespace("tailordb");

    const result = await runCommand(generateCommand, ["--yes", "--rename", "Ghost:Person"]);

    expect(result.success).toBe(false);
    expect(String(result.error)).toContain(
      "`renames` / `--rename` does not match a removed + added table pair: Ghost:Person",
    );
    expect(fs.existsSync(path.join(entry.migrationsDir, "0001"))).toBe(false);
  });

  test("rejects an unmatched type drop flag before writing", async () => {
    const entry = addRenamedTypeNamespace("tailordb");

    const result = await runCommand(generateCommand, ["--yes", "--drop", "Ghost"]);

    expect(result.success).toBe(false);
    expect(String(result.error)).toContain(
      "`drops` / `--drop` does not match a removed table: Ghost",
    );
    expect(fs.existsSync(path.join(entry.migrationsDir, "0001"))).toBe(false);
  });
});

describe("tailordb migration generate with a foreign key to a renamed table", () => {
  const reference = (target: string) =>
    ({
      type: "uuid",
      required: false,
      foreignKey: true,
      foreignKeyType: target,
      foreignKeyField: "id",
    }) as const;

  interface OrderSchema {
    parent: string;
    order: string;
    field: string;
  }

  function addNamespaceWithOrder(baseline: OrderSchema, local: OrderSchema): TestNamespace {
    const migrationsDir = path.join(tmpDir, "tailordb");
    const baselineOrder = snapshotType(baseline.order);
    baselineOrder.fields[baseline.field] = reference(baseline.parent);
    writeInitialSchema(migrationsDir, {
      [baseline.parent]: snapshotType(baseline.parent),
      [baseline.order]: baselineOrder,
    });
    const localOrder = parsedType(local.order);
    localOrder.fields[local.field] = { name: local.field, config: reference(local.parent) };
    const entry = {
      namespace: "tailordb",
      migrationsDir,
      localTypes: { [local.parent]: parsedType(local.parent), [local.order]: localOrder },
    };
    state.namespaces.push(entry);
    return entry;
  }

  describe("when the referencing table is renamed too", () => {
    const addBothRenamed = () =>
      addNamespaceWithOrder(
        { parent: "Customer", order: "Order", field: "customerId" },
        { parent: "Client", order: "Purchase", field: "customerId" },
      );

    test("skips the dependent rename prompt after the referenced table rename is declined", async () => {
      const entry = addBothRenamed();
      vi.mocked(canPrompt).mockReturnValue(true);
      vi.mocked(prompt.confirm).mockResolvedValue(true).mockResolvedValueOnce(false);
      vi.mocked(prompt.text).mockResolvedValue("The old table is no longer needed");

      const result = await runCommand(generateCommand, []);

      expect(result.success).toBe(true);
      expect(prompt.confirm).toHaveBeenCalledWith({
        message:
          "Customer was removed and Client was added with a compatible schema. Was it renamed to Client?",
        default: true,
      });
      expect(prompt.confirm).not.toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining("Order was removed") }),
      );
      const diff = loadDiff(path.join(entry.migrationsDir, "0001", "diff.json"));
      expect(diff.changes.every((change) => !change.kind.endsWith("_renamed"))).toBe(true);
    });

    test("records both renames with a --rename for each", async () => {
      const entry = addBothRenamed();

      const result = await runCommand(generateCommand, [
        "--yes",
        "--rename",
        "Customer:Client",
        "--rename",
        "Order:Purchase",
      ]);

      expect(result.success).toBe(true);
      const diff = loadDiff(path.join(entry.migrationsDir, "0001", "diff.json"));
      expect(diff.changes).toEqual([
        expect.objectContaining({ kind: "table_renamed", previousTableName: "Customer" }),
        expect.objectContaining({ kind: "table_renamed", previousTableName: "Order" }),
      ]);
    });

    test("leaves the referencing table unresolved when only the other rename is given", async () => {
      const entry = addBothRenamed();

      const result = await runCommand(generateCommand, ["--yes", "--rename", "Customer:Client"]);

      expect(result.success).toBe(false);
      expect(result.error).toMatchObject({ code: "MIGRATION_RENAME_UNRESOLVED" });
      expect(String(result.error)).toContain("- Order → Purchase? (namespace: tailordb)");
      expect(fs.existsSync(path.join(entry.migrationsDir, "0001"))).toBe(false);
    });

    test("writes the referencing table as removed and added when the other table is dropped", async () => {
      const entry = addBothRenamed();

      const result = await runCommand(generateCommand, ["--yes", "--drop", "Customer"]);

      expect(result.success).toBe(true);
      const diff = loadDiff(path.join(entry.migrationsDir, "0001", "diff.json"));
      expect(diff.changes.map((c) => `${c.kind} ${c.tableName}`).toSorted()).toEqual([
        "table_added Client",
        "table_added Purchase",
        "table_removed Customer",
        "table_removed Order",
      ]);
    });
  });

  describe("when the referencing table is listed before the table it points at", () => {
    const addReferencingFirst = () => {
      const migrationsDir = path.join(tmpDir, "tailordb");
      const baselineOrder = snapshotType("Order");
      baselineOrder.fields.customerId = reference("Customer");
      writeInitialSchema(migrationsDir, {
        Order: baselineOrder,
        Customer: snapshotType("Customer"),
      });
      const localOrder = parsedType("Purchase");
      localOrder.fields.customerId = { name: "customerId", config: reference("Client") };
      const entry = {
        namespace: "tailordb",
        migrationsDir,
        localTypes: { Purchase: localOrder, Client: parsedType("Client") },
      };
      state.namespaces.push(entry);
      return entry;
    };

    test("asks about the table it points at first, so declining that one does not leave a rename that cannot hold", async () => {
      const entry = addReferencingFirst();
      vi.mocked(canPrompt).mockReturnValue(true);
      vi.mocked(prompt.confirm).mockResolvedValue(true).mockResolvedValueOnce(false);
      vi.mocked(prompt.text).mockResolvedValue("The old table is no longer needed");

      const result = await runCommand(generateCommand, []);

      expect(result.success).toBe(true);
      expect(vi.mocked(prompt.confirm).mock.calls[0]?.[0]).toMatchObject({
        message: expect.stringContaining("Customer was removed"),
      });
      expect(prompt.confirm).not.toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining("Order was removed") }),
      );
      const diff = loadDiff(path.join(entry.migrationsDir, "0001", "diff.json"));
      expect(diff.changes.every((change) => !change.kind.endsWith("_renamed"))).toBe(true);
    });
  });

  describe("when the renamed tables point at each other", () => {
    const addPointingAtEachOther = () => {
      const migrationsDir = path.join(tmpDir, "tailordb");
      const baselineCustomer = snapshotType("Customer");
      baselineCustomer.fields.lastOrderId = reference("Order");
      const baselineOrder = snapshotType("Order");
      baselineOrder.fields.customerId = reference("Customer");
      writeInitialSchema(migrationsDir, { Customer: baselineCustomer, Order: baselineOrder });
      const localClient = parsedType("Client");
      localClient.fields.lastOrderId = { name: "lastOrderId", config: reference("Purchase") };
      const localPurchase = parsedType("Purchase");
      localPurchase.fields.customerId = { name: "customerId", config: reference("Client") };
      const entry = {
        namespace: "tailordb",
        migrationsDir,
        localTypes: { Client: localClient, Purchase: localPurchase },
      };
      state.namespaces.push(entry);
      return entry;
    };

    test("reports the undecided referenced table when only the table that points at it is renamed", async () => {
      const entry = addPointingAtEachOther();

      const result = await runCommand(generateCommand, ["--yes", "--rename", "Order:Purchase"]);

      expect(result.success).toBe(false);
      expect(result.error).toMatchObject({ code: "MIGRATION_RENAME_UNRESOLVED" });
      expect(String(result.error)).toContain("- Customer → Client? (namespace: tailordb)");
      expect(fs.existsSync(path.join(entry.migrationsDir, "0001"))).toBe(false);
    });

    test("takes back a confirmed rename when the rename it points at is declined afterwards", async () => {
      const entry = addPointingAtEachOther();
      vi.mocked(canPrompt).mockReturnValue(true);
      vi.mocked(prompt.confirm).mockResolvedValue(false).mockResolvedValueOnce(true);
      vi.mocked(prompt.text).mockResolvedValue("The old table is no longer needed");

      const result = await runCommand(generateCommand, []);

      expect(result.success).toBe(true);
      const diff = loadDiff(path.join(entry.migrationsDir, "0001", "diff.json"));
      expect(diff.changes.every((change) => !change.kind.endsWith("_renamed"))).toBe(true);
    });
  });

  describe("when the foreign key field is renamed too", () => {
    const addFieldRenamed = () =>
      addNamespaceWithOrder(
        { parent: "User", order: "Order", field: "userId" },
        { parent: "Person", order: "Order", field: "personId" },
      );

    test("skips the dependent rename prompt after the referenced table rename is declined", async () => {
      const entry = addFieldRenamed();
      vi.mocked(canPrompt).mockReturnValue(true);
      vi.mocked(prompt.confirm).mockResolvedValue(true).mockResolvedValueOnce(false);
      vi.mocked(prompt.text).mockResolvedValue("The old table is no longer needed");

      const result = await runCommand(generateCommand, []);

      expect(result.success).toBe(true);
      expect(prompt.confirm).toHaveBeenCalledWith({
        message:
          "User was removed and Person was added with a compatible schema. Was it renamed to Person?",
        default: true,
      });
      expect(prompt.confirm).not.toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining("Order.userId was removed") }),
      );
      const diff = loadDiff(path.join(entry.migrationsDir, "0001", "diff.json"));
      expect(diff.changes.every((change) => !change.kind.endsWith("_renamed"))).toBe(true);
    });

    test("records the field rename next to the table rename", async () => {
      const entry = addFieldRenamed();

      const result = await runCommand(generateCommand, [
        "--yes",
        "--rename",
        "User:Person",
        "--rename",
        "Order.userId:personId",
      ]);

      expect(result.success).toBe(true);
      const diff = loadDiff(path.join(entry.migrationsDir, "0001", "diff.json"));
      const script = fs.readFileSync(path.join(entry.migrationsDir, "0001", "migrate.ts"), "utf8");
      expect(script).toContain('renameOrderPersonId: { dependsOn: ["copyUserToPerson"]');
      expect(diff.changes).toEqual([
        expect.objectContaining({ kind: "table_renamed", previousTableName: "User" }),
        expect.objectContaining({
          kind: "field_renamed",
          tableName: "Order",
          previousFieldName: "userId",
          fieldName: "personId",
        }),
      ]);
    });

    test("leaves the field unresolved when only the table rename is given", async () => {
      const entry = addFieldRenamed();

      const result = await runCommand(generateCommand, ["--yes", "--rename", "User:Person"]);

      expect(result.success).toBe(false);
      expect(result.error).toMatchObject({ code: "MIGRATION_RENAME_UNRESOLVED" });
      expect(String(result.error)).toContain("- Order.userId → personId? (namespace: tailordb)");
      expect(fs.existsSync(path.join(entry.migrationsDir, "0001"))).toBe(false);
    });

    test("reports the undecided table when only the field rename is given", async () => {
      const entry = addFieldRenamed();

      const result = await runCommand(generateCommand, [
        "--yes",
        "--rename",
        "Order.userId:personId",
      ]);

      expect(result.success).toBe(false);
      expect(result.error).toMatchObject({ code: "MIGRATION_RENAME_UNRESOLVED" });
      expect(String(result.error)).toContain("- User → Person? (namespace: tailordb)");
      expect(fs.existsSync(path.join(entry.migrationsDir, "0001"))).toBe(false);
    });

    test("writes the field as removed and added when the table is dropped", async () => {
      const entry = addFieldRenamed();

      const result = await runCommand(generateCommand, ["--yes", "--drop", "User"]);

      expect(result.success).toBe(true);
      const diff = loadDiff(path.join(entry.migrationsDir, "0001", "diff.json"));
      expect(diff.changes.map((c) => `${c.kind} ${c.tableName}`).toSorted()).toEqual([
        "field_added Order",
        "field_removed Order",
        "table_added Person",
        "table_removed User",
      ]);
    });
  });
});

describe("tailordb migration generate rename candidates of each kind", () => {
  interface Schemas {
    baseline: Record<string, ReturnType<typeof snapshotType>>;
    local: Record<string, ReturnType<typeof parsedType>>;
  }

  function addressMembers(names: readonly string[]) {
    return Object.fromEntries(names.map((name) => [name, { type: "string", required: false }]));
  }

  const kinds = [
    {
      kind: "table",
      removed: ["User", "Account", "Order"],
      added: ["Person", "Member", "Purchase"],
      target: (name: string) => name,
      schemas: (removed: readonly string[], added: readonly string[]): Schemas => ({
        baseline: Object.fromEntries(removed.map((name) => [name, snapshotType(name)])),
        local: Object.fromEntries(added.map((name) => [name, parsedType(name)])),
      }),
      renamed: (previous: string, next: string) =>
        expect.objectContaining({
          kind: "table_renamed",
          previousTableName: previous,
          tableName: next,
        }),
      conflictMessage: "`renames` / `--rename` and `drops` / `--drop` conflict for: User, Account",
      unresolvedMessage:
        "Possible rename(s) detected:\n  - Order → Member, Purchase? (namespace: tailordb)",
      confirmMessage:
        "User was removed and Person was added with a compatible schema. Was it renamed to Person?",
      selectPrompt: {
        message: "User was removed. Was it renamed to one of these added tables?",
        choices: [
          { name: "Yes, renamed to Person", value: "Person" },
          { name: "Yes, renamed to Member", value: "Member" },
          { name: "No, User was removed", value: null },
        ],
      },
    },
    {
      kind: "field",
      removed: ["name", "email", "phone"],
      added: ["displayName", "mail", "tel"],
      target: (name: string) => `User.${name}`,
      schemas: (removed: readonly string[], added: readonly string[]): Schemas => {
        const baseline = snapshotType("User");
        const local = parsedType("User");
        delete baseline.fields.name;
        delete local.fields.name;
        for (const name of removed) baseline.fields[name] = { type: "string", required: true };
        for (const name of added) {
          local.fields[name] = { name, config: { type: "string", required: true } };
        }
        return { baseline: { User: baseline }, local: { User: local } };
      },
      renamed: (previous: string, next: string) =>
        expect.objectContaining({
          kind: "field_renamed",
          tableName: "User",
          previousFieldName: previous,
          fieldName: next,
        }),
      conflictMessage:
        "`renames` / `--rename` and `drops` / `--drop` conflict for: User.name, User.email",
      unresolvedMessage:
        "Possible rename(s) detected:\n  - User.phone → mail, tel? (namespace: tailordb)",
      confirmMessage:
        "User.name was removed and displayName was added with a compatible type. Was it renamed to displayName?",
      selectPrompt: {
        message: "User.name was removed. Was it renamed to one of these added fields?",
        choices: [
          { name: "Yes, renamed to displayName", value: "displayName" },
          { name: "Yes, renamed to mail", value: "mail" },
          { name: "No, name was removed", value: null },
        ],
      },
    },
    {
      kind: "nested member",
      removed: ["zip", "city", "street"],
      added: ["zipCode", "town", "road"],
      target: (name: string) => `User.address.${name}`,
      schemas: (removed: readonly string[], added: readonly string[]): Schemas => {
        const baseline = snapshotType("User");
        baseline.fields.address = {
          type: "nested",
          required: false,
          fields: addressMembers(removed),
        };
        const local = parsedType("User");
        local.fields.address = {
          name: "address",
          config: { type: "nested", required: false, fields: addressMembers(added) },
        };
        return { baseline: { User: baseline }, local: { User: local } };
      },
      renamed: (previous: string, next: string) =>
        expect.objectContaining({
          kind: "field_modified",
          tableName: "User",
          fieldName: "address",
          memberRenames: [{ previousPath: [previous], path: [next] }],
        }),
      conflictMessage:
        "`renames` / `--rename` and `drops` / `--drop` conflict for: User.address.zip, User.address.city",
      unresolvedMessage:
        "Possible rename(s) detected:\n  - User.address.street → town, road? (namespace: tailordb)",
      confirmMessage:
        "User.address.zip was removed and zipCode was added with a compatible type. Was it renamed to zipCode?",
      selectPrompt: {
        message: "User.address.zip was removed. Was it renamed to one of these added members?",
        choices: [
          { name: "Yes, renamed to zipCode", value: "zipCode" },
          { name: "Yes, renamed to town", value: "town" },
          { name: "No, zip was removed", value: null },
        ],
      },
    },
  ];

  function addSchemas(schemas: Schemas): string {
    const migrationsDir = path.join(tmpDir, "tailordb");
    writeInitialSchema(migrationsDir, schemas.baseline);
    state.namespaces.push({ namespace: "tailordb", migrationsDir, localTypes: schemas.local });
    return migrationsDir;
  }

  function addEveryKind(): string {
    const baselineUser = snapshotType("User");
    baselineUser.fields.address = {
      type: "nested",
      required: false,
      fields: addressMembers(["zip"]),
    };
    const localUser = renamedType("User", "displayName");
    localUser.fields.address = {
      name: "address",
      config: { type: "nested", required: false, fields: addressMembers(["zipCode"]) },
    };
    return addSchemas({
      baseline: { Account: snapshotType("Account"), User: baselineUser },
      local: { Person: parsedType("Person"), User: localUser },
    });
  }

  function generatedChanges(migrationsDir: string) {
    return loadDiff(path.join(migrationsDir, "0001", "diff.json")).changes;
  }

  beforeEach(() => {
    vi.mocked(canPrompt).mockReturnValue(true);
    vi.mocked(prompt.confirm).mockResolvedValue(true);
  });

  test.each(kinds)(
    "rejects every $kind that both --rename and --drop name",
    async ({ removed, added, target, schemas, conflictMessage }) => {
      const migrationsDir = addSchemas(schemas(removed, added));

      const result = await runCommand(generateCommand, [
        "--yes",
        "--rename",
        `${target(removed[0]!)}:${added[0]}`,
        "--rename",
        `${target(removed[1]!)}:${added[1]}`,
        "--drop",
        target(removed[0]!),
        "--drop",
        target(removed[1]!),
      ]);

      expect(result.error).toMatchObject({
        code: "MIGRATION_RENAME_DROP_CONFLICT",
        message: conflictMessage,
      });
      expect(fs.existsSync(path.join(migrationsDir, "0001"))).toBe(false);
    },
  );

  test.each(kinds)(
    "reports only the $kind candidates and targets that flags leave open",
    async ({ removed, added, target, schemas, unresolvedMessage }) => {
      addSchemas(schemas(removed, added));

      const result = await runCommand(generateCommand, [
        "--yes",
        "--rename",
        `${target(removed[0]!)}:${added[0]}`,
        "--drop",
        target(removed[1]!),
      ]);

      expect(result.error).toMatchObject({
        code: "MIGRATION_RENAME_UNRESOLVED",
        message: unresolvedMessage,
      });
    },
  );

  test.each(kinds)(
    "does not ask about a $kind whose only target an earlier answer claimed",
    async ({ removed, added, target, schemas, renamed, confirmMessage }) => {
      const migrationsDir = addSchemas(schemas(removed.slice(0, 2), added.slice(0, 1)));

      const result = await runCommand(generateCommand, []);

      expect(result.success).toBe(true);
      expect(prompt.confirm).toHaveBeenCalledWith({ message: confirmMessage, default: true });
      expect(prompt.confirm).not.toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining(`${target(removed[1]!)} was removed`),
        }),
      );
      expect(generatedChanges(migrationsDir)).toEqual(
        expect.arrayContaining([renamed(removed[0]!, added[0]!)]),
      );
    },
  );

  test.each(kinds)(
    "offers every compatible target of a $kind to choose from",
    async ({ removed, added, schemas, renamed, selectPrompt }) => {
      const migrationsDir = addSchemas(schemas(removed.slice(0, 1), added.slice(0, 2)));
      vi.mocked(prompt.select).mockResolvedValue(added[1]);

      const result = await runCommand(generateCommand, []);

      expect(result.success).toBe(true);
      expect(prompt.select).toHaveBeenCalledWith(selectPrompt);
      expect(generatedChanges(migrationsDir)).toEqual(
        expect.arrayContaining([renamed(removed[0]!, added[1]!)]),
      );
    },
  );

  test("reports conflicting fields first, then nested members, then tables", async () => {
    addEveryKind();
    const tableFlags = ["--rename", "Account:Person", "--drop", "Account"];
    const memberFlags = ["--rename", "User.address.zip:zipCode", "--drop", "User.address.zip"];
    const fieldFlags = ["--rename", "User.name:displayName", "--drop", "User.name"];

    const everyKind = await runCommand(generateCommand, [
      "--yes",
      ...tableFlags,
      ...memberFlags,
      ...fieldFlags,
    ]);
    const withoutFields = await runCommand(generateCommand, [
      "--yes",
      ...tableFlags,
      ...memberFlags,
    ]);

    expect(everyKind.error).toMatchObject({
      message: "`renames` / `--rename` and `drops` / `--drop` conflict for: User.name",
    });
    expect(withoutFields.error).toMatchObject({
      message: "`renames` / `--rename` and `drops` / `--drop` conflict for: User.address.zip",
    });
  });

  test("records each kind of rename that migrateGenerate() takes as a spec", async () => {
    const migrationsDir = addEveryKind();

    const result = await generate({
      renames: [
        { previousTableName: "Account", tableName: "Person" },
        { tableName: "User", previousFieldName: "name", fieldName: "displayName" },
        { tableName: "User", fieldName: "address", previousPath: ["zip"], path: ["zipCode"] },
      ],
      confirm: () => true,
    });

    expect(result.changed).toBe(true);
    expect(generatedChanges(migrationsDir)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "table_renamed",
          previousTableName: "Account",
          tableName: "Person",
        }),
        expect.objectContaining({
          kind: "field_renamed",
          tableName: "User",
          previousFieldName: "name",
          fieldName: "displayName",
        }),
        expect.objectContaining({
          kind: "field_modified",
          tableName: "User",
          fieldName: "address",
          memberRenames: [{ previousPath: ["zip"], path: ["zipCode"] }],
        }),
      ]),
    );
  });

  test("records each kind of removal that migrateGenerate() takes as a drop spec", async () => {
    const migrationsDir = addEveryKind();

    const result = await generate({
      drops: [
        { tableName: "Account" },
        { tableName: "User", fieldName: "name" },
        { tableName: "User", fieldName: "address", path: ["zip"] },
      ],
      confirm: () => true,
    });

    expect(result.changed).toBe(true);
    expect(generatedChanges(migrationsDir)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "table_removed", tableName: "Account" }),
        expect.objectContaining({ kind: "field_removed", tableName: "User", fieldName: "name" }),
      ]),
    );
  });

  test.each([
    {
      name: "a rename and a drop of one field",
      options: {
        renames: [{ tableName: "User", previousFieldName: "name", fieldName: "displayName" }],
        drops: [{ tableName: "User", fieldName: "name" }],
      },
      code: "MIGRATION_RENAME_DROP_CONFLICT",
      message: "`renames` / `--rename` and `drops` / `--drop` conflict for: User.name",
    },
    {
      name: "a nested member rename that matches no removed member",
      options: {
        renames: [
          { tableName: "User", fieldName: "address", previousPath: ["fax"], path: ["telefax"] },
        ],
      },
      code: "MIGRATION_FLAG_UNMATCHED",
      message:
        "`renames` / `--rename` does not match a removed + added nested member pair: User.address.fax:telefax",
    },
    {
      name: "a field rename whose old and new names are the same",
      options: { renames: [{ tableName: "User", previousFieldName: "name", fieldName: "name" }] },
      code: "MIGRATION_FLAG_UNMATCHED",
      message: "`renames` / `--rename` does not match a removed + added field pair: User.name:name",
    },
    {
      name: "a table rename whose old and new names are the same",
      options: { renames: [{ previousTableName: "User", tableName: "User" }] },
      code: "MIGRATION_FLAG_UNMATCHED",
      message: "`renames` / `--rename` does not match a removed + added table pair: User:User",
    },
    {
      name: "a table drop that matches no removed table",
      options: { drops: [{ tableName: "Ghost" }] },
      code: "MIGRATION_FLAG_UNMATCHED",
      message: "`drops` / `--drop` does not match a removed table: Ghost",
    },
    {
      name: "a conversion of a field whose type did not change",
      options: { expandContracts: [{ tableName: "Person", fieldName: "name" }] },
      code: "MIGRATION_EXPAND_CONTRACT_UNMATCHED",
      message:
        "`expandContracts` / `--expand-contract` does not match a field whose type or array-ness changed: Person.name",
    },
  ])("names the specs of $name in the CLI's notation", async ({ options, code, message }) => {
    const migrationsDir = addEveryKind();

    const error = await generate({ ...options, confirm: () => true }).catch(
      (failure: unknown) => failure,
    );

    expect(error).toMatchObject({ code, message });
    expect(fs.existsSync(path.join(migrationsDir, "0001"))).toBe(false);
  });

  test("still offers a table whose dotted name matches a field that --rename claimed", async () => {
    addSchemas({
      baseline: { Account: snapshotType("Account"), User: snapshotType("User") },
      local: {
        "User.displayName": parsedType("User.displayName"),
        User: renamedType("User", "displayName"),
      },
    });

    const result = await runCommand(generateCommand, [
      "--yes",
      "--rename",
      "User.name:displayName",
    ]);

    expect(result.error).toMatchObject({
      code: "MIGRATION_RENAME_UNRESOLVED",
      message:
        "Possible rename(s) detected:\n  - Account → User.displayName? (namespace: tailordb)",
    });
  });

  test("does not offer a field whose dotted key matches a field renamed earlier in the run", async () => {
    const snapshotWithField = (tableName: string, fieldName: string) => {
      const type = snapshotType(tableName);
      type.fields[fieldName] = type.fields.name!;
      delete type.fields.name;
      return type;
    };
    addSchemas({
      baseline: { A: snapshotWithField("A", "b.c"), "A.b": snapshotWithField("A.b", "x") },
      local: { A: renamedType("A", "d"), "A.b": renamedType("A.b", "c") },
    });

    await runCommand(generateCommand, []);

    expect(prompt.confirm).toHaveBeenCalledWith({
      message: "A.b.c was removed and d was added with a compatible type. Was it renamed to d?",
      default: true,
    });
    expect(prompt.confirm).not.toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("A.b.x was removed") }),
    );
  });

  test("reports unresolved tables, then fields, then nested members", async () => {
    addEveryKind();

    const result = await runCommand(generateCommand, ["--yes"]);

    expect(result.error).toMatchObject({
      code: "MIGRATION_RENAME_UNRESOLVED",
      message: [
        "Possible rename(s) detected:",
        "  - Account → Person? (namespace: tailordb)",
        "  - User.name → displayName? (namespace: tailordb)",
        "  - User.address.zip → zipCode? (namespace: tailordb)",
      ].join("\n"),
    });
  });

  test("asks about tables, then fields, then nested members", async () => {
    const [table, field, member] = kinds;
    const migrationsDir = addEveryKind();

    const result = await runCommand(generateCommand, []);

    expect(result.success).toBe(true);
    expect(vi.mocked(prompt.confirm).mock.calls.slice(0, 3)).toEqual([
      [
        {
          message:
            "Account was removed and Person was added with a compatible schema. Was it renamed to Person?",
          default: true,
        },
      ],
      [{ message: field!.confirmMessage, default: true }],
      [{ message: member!.confirmMessage, default: true }],
    ]);
    expect(generatedChanges(migrationsDir)).toEqual(
      expect.arrayContaining([
        table!.renamed("Account", "Person"),
        field!.renamed("name", "displayName"),
        member!.renamed("zip", "zipCode"),
      ]),
    );
  });
});

describe("tailordb migration generate run again on a table with a described permission policy", () => {
  const describedPolicies = {
    ...parsedType("Event"),
    permissions: {
      record: {
        create: [{ conditions: [], description: "anyone creates", permit: "allow" as const }],
        read: [
          { conditions: [], permit: "allow" as const, description: "b" },
          { conditions: [], description: "a", permit: "allow" as const },
        ],
        update: [],
        delete: [],
      },
    },
  };

  function addEvent(): string {
    const migrationsDir = path.join(tmpDir, "tailordb");
    state.namespaces.push({
      namespace: "tailordb",
      migrationsDir,
      localTypes: { Event: describedPolicies },
    });
    return migrationsDir;
  }

  test("writes nothing", async () => {
    const migrationsDir = addEvent();
    const first = await generate({ confirm: () => true });
    expect(first.migrations.map((migration) => migration.kind)).toEqual(["initial"]);

    const second = await generate({ confirm: () => true });

    expect(second.changed).toBe(false);
    expect(second.migrations).toEqual([]);
    expect(fs.readdirSync(migrationsDir)).toEqual(["0000"]);
  });

  test("accepts --data-only right after the first run", async () => {
    addEvent();
    await generate({ confirm: () => true });

    const result = await generate({ dataOnly: true });

    expect(result.migrations.map((migration) => migration.kind)).toEqual(["dataOnly"]);
  });
});

describe("tailordb migration generate --data-only", () => {
  test.each([
    { outcome: "does not open", terminal: "without an interactive terminal", interactive: false },
    { outcome: "opens", terminal: "in an interactive terminal", interactive: true },
  ])("$outcome the configured editor $terminal", async ({ interactive }) => {
    vi.stubEnv("EDITOR", "true");
    vi.mocked(canPrompt).mockReturnValue(interactive);
    addNamespace(tmpDir, "tailordb", "User", parsedType("User"));
    using stderr = captureStderr();

    const result = await runCommand(generateCommand, ["--data-only", "--yes"]);

    expect(result.success).toBe(true);
    expect(stderr.output.includes("Opening migrate.ts")).toBe(interactive);
  });

  test("creates a script-only migration with the configured runtime modes when the schema is unchanged", async () => {
    const entry = addNamespace(tmpDir, "tailordb", "User", parsedType("User"));
    const modes = enableRuntimeModes();

    const result = await runCommand(generateCommand, ["--data-only", "--yes"]);

    expect(result.success).toBe(true);
    const diff = loadDiff(path.join(entry.migrationsDir, "0001", "diff.json"));
    expect(diff.changes).toEqual([]);
    expect(diff).toMatchObject(modes);
    expect(diff.requiresMigrationScript).toBe(true);
    const script = fs.readFileSync(path.join(entry.migrationsDir, "0001", "migrate.ts"), "utf8");
    expect(script).toContain("export const steps = {");
    expect(fs.existsSync(path.join(entry.migrationsDir, "0001", "db.ts"))).toBe(true);
    expect(fs.existsSync(path.join(entry.migrationsDir, "0001", "db.pglite.ts"))).toBe(true);
    const replayed = reconstructSnapshotFromMigrations(entry.migrationsDir);
    expect(replayed?.tables.User?.fields.name?.type).toBe("string");
  });

  test("has no flag to choose the form of the script", async () => {
    const entry = addNamespace(tmpDir, "tailordb", "User", parsedType("User"));

    const result = await runCommand(generateCommand, ["--data-only", "--yes", "--main"]);

    expect(result.success).toBe(false);
    expect(fs.existsSync(path.join(entry.migrationsDir, "0001"))).toBe(false);
  });

  test("creates the script as steps by default", async () => {
    const entry = addNamespace(tmpDir, "tailordb", "User", parsedType("User"));

    const result = await runCommand(generateCommand, ["--data-only", "--yes"]);

    expect(result.success).toBe(true);
    const scriptPath = path.join(entry.migrationsDir, "0001", "migrate.ts");
    expect(analyzeMigrationScriptSource(fs.readFileSync(scriptPath, "utf8"), scriptPath)).toEqual({
      kind: "steps",
      order: ["migrate"],
    });
  });

  test("records the --name description in the diff", async () => {
    const entry = addNamespace(tmpDir, "tailordb", "User", parsedType("User"));

    const result = await runCommand(generateCommand, [
      "--data-only",
      "--yes",
      "--name",
      "backfill user names",
    ]);

    expect(result.success).toBe(true);
    const diff = loadDiff(path.join(entry.migrationsDir, "0001", "diff.json"));
    expect(diff.description).toBe("backfill user names");
  });

  test("fails when the namespace has pending schema changes", async () => {
    const userWithoutName = parsedType("User");
    delete userWithoutName.fields.name;
    const entry = addNamespace(tmpDir, "tailordb", "User", userWithoutName);

    const result = await runCommand(generateCommand, ["--data-only", "--yes"]);

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({
      code: "MIGRATION_SCHEMA_CHANGES_PENDING",
      message: expect.stringContaining("schema changes"),
      suggestion: expect.stringContaining("--data-only"),
    });
    expect(fs.existsSync(path.join(entry.migrationsDir, "0001"))).toBe(false);
  });

  test("fails when the namespace has no migration baseline", async () => {
    const migrationsDir = path.join(tmpDir, "tailordb");
    state.namespaces.push({
      namespace: "tailordb",
      migrationsDir,
      localTypes: { User: parsedType("User") },
    });

    const result = await runCommand(generateCommand, ["--data-only", "--yes"]);

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({
      code: "MIGRATION_BASELINE_NOT_FOUND",
      suggestion: expect.stringContaining("initial schema snapshot"),
    });
    expect(fs.existsSync(path.join(migrationsDir, "0000"))).toBe(false);
  });

  test("rejects schema-change flags combined with --data-only", async () => {
    const entry = addNamespace(tmpDir, "tailordb", "User", parsedType("User"));

    for (const flags of [
      ["--init"],
      ["--rename", "User.name:displayName"],
      ["--drop", "User.name"],
      ["--expand-contract", "User.name"],
    ]) {
      const result = await runCommand(generateCommand, ["--data-only", "--yes", ...flags]);

      expect(result.success).toBe(false);
      expect(String(result.error)).toContain(
        "cannot be used together with `dataOnly` / `--data-only`",
      );
    }
    expect(fs.existsSync(path.join(entry.migrationsDir, "0001"))).toBe(false);
  });

  test.each([
    { name: "left out", namespaceArgs: [] },
    { name: "empty", namespaceArgs: ["--namespace", ""] },
  ])(
    "requires --namespace when multiple namespaces are configured and it is $name",
    async ({ namespaceArgs }) => {
      const first = addNamespace(tmpDir, "tailordb", "User", parsedType("User"));
      const second = addNamespace(tmpDir, "analyticsdb", "Account", parsedType("Account"));

      const result = await runCommand(generateCommand, ["--data-only", "--yes", ...namespaceArgs]);

      expect(result.success).toBe(false);
      expect(result.error).toMatchObject({
        code: "MIGRATION_NAMESPACE_REQUIRED",
        suggestion: expect.stringContaining("`namespace` / `--namespace`"),
        context: { namespaces: ["tailordb", "analyticsdb"] },
      });
      expect(fs.existsSync(path.join(first.migrationsDir, "0001"))).toBe(false);
      expect(fs.existsSync(path.join(second.migrationsDir, "0001"))).toBe(false);
    },
  );

  test("targets only the namespace named by --namespace", async () => {
    const untouched = addNamespace(tmpDir, "tailordb", "User", parsedType("User"));
    const targeted = addNamespace(tmpDir, "analyticsdb", "Account", parsedType("Account"));

    const result = await runCommand(generateCommand, [
      "--data-only",
      "--yes",
      "--namespace",
      "analyticsdb",
    ]);

    expect(result.success).toBe(true);
    expect(fs.existsSync(path.join(targeted.migrationsDir, "0001", "migrate.ts"))).toBe(true);
    expect(fs.existsSync(path.join(untouched.migrationsDir, "0001"))).toBe(false);
  });

  test("ignores invalid migration files outside the target namespace", async () => {
    const unrelated = addNamespace(tmpDir, "tailordb", "User", parsedType("User"));
    const targeted = addNamespace(tmpDir, "analyticsdb", "Account", parsedType("Account"));
    fs.writeFileSync(path.join(unrelated.migrationsDir, "0000", "schema.json"), "{");

    const result = await runCommand(generateCommand, [
      "--data-only",
      "--yes",
      "--namespace",
      "analyticsdb",
    ]);

    expect(result.success).toBe(true);
    expect(fs.existsSync(path.join(targeted.migrationsDir, "0001", "migrate.ts"))).toBe(true);
    expect(fs.existsSync(path.join(unrelated.migrationsDir, "0001"))).toBe(false);
  });

  test("resets only the target namespace with --init --namespace", async () => {
    const kept = addNamespace(tmpDir, "tailordb", "User", parsedType("User"));
    const reset = addNamespace(tmpDir, "analyticsdb", "Account", parsedType("Account"));
    fs.writeFileSync(path.join(reset.migrationsDir, "0000", "stale.txt"), "");
    const keptSchema = fs.readFileSync(
      path.join(kept.migrationsDir, "0000", "schema.json"),
      "utf8",
    );
    using _json = jsonMode();
    using stdout = captureStdout();

    const result = await runCommand(generateCommand, [
      "--init",
      "--yes",
      "--namespace",
      "analyticsdb",
    ]);

    expect(result.success).toBe(true);
    expect(fs.existsSync(path.join(reset.migrationsDir, "0000", "stale.txt"))).toBe(false);
    expect(fs.existsSync(path.join(reset.migrationsDir, "0000", "schema.json"))).toBe(true);
    expect(fs.readFileSync(path.join(kept.migrationsDir, "0000", "schema.json"), "utf8")).toBe(
      keptSchema,
    );
    expect(JSON.parse(stdout.output)).toMatchObject({
      clearedNamespaces: ["analyticsdb"],
      migrations: [expect.objectContaining({ namespace: "analyticsdb" })],
    });
  });

  test("rejects --init --namespace for an unknown namespace without deleting anything", async () => {
    const kept = addNamespace(tmpDir, "tailordb", "User", parsedType("User"));

    const result = await runCommand(generateCommand, ["--init", "--yes", "--namespace", "missing"]);

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ code: "TAILORDB_NAMESPACE_NOT_FOUND" });
    expect(fs.existsSync(path.join(kept.migrationsDir, "0000", "schema.json"))).toBe(true);
  });

  test("rejects --init --namespace when another namespace's migrations are nested inside the target's", async () => {
    const parent = addNamespace(tmpDir, "tailordb", "User", parsedType("User"));
    const nested = addNamespace(tmpDir, "analyticsdb", "Account", parsedType("Account"));
    const nestedDir = path.join(parent.migrationsDir, "analyticsdb");
    fs.renameSync(nested.migrationsDir, nestedDir);
    nested.migrationsDir = nestedDir;

    const result = await runCommand(generateCommand, [
      "--init",
      "--yes",
      "--namespace",
      "tailordb",
    ]);

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ code: "MIGRATION_GENERATE_OPTIONS_CONFLICT" });
    expect(fs.existsSync(path.join(nestedDir, "0000", "schema.json"))).toBe(true);
  });

  test("rejects --init --namespace when another namespace reaches the target's directory through a symlink", async () => {
    const parent = addNamespace(tmpDir, "tailordb", "User", parsedType("User"));
    const nested = addNamespace(tmpDir, "analyticsdb", "Account", parsedType("Account"));
    const nestedDir = path.join(parent.migrationsDir, "analyticsdb");
    fs.renameSync(nested.migrationsDir, nestedDir);
    const link = path.join(tmpDir, "analytics-link");
    fs.symlinkSync(nestedDir, link);
    nested.migrationsDir = link;

    const result = await runCommand(generateCommand, [
      "--init",
      "--yes",
      "--namespace",
      "tailordb",
    ]);

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ code: "MIGRATION_GENERATE_OPTIONS_CONFLICT" });
    expect(fs.existsSync(path.join(nestedDir, "0000", "schema.json"))).toBe(true);
  });

  test("rejects --init --namespace when another namespace's configured path inside the target is a symlink to elsewhere", async () => {
    const parent = addNamespace(tmpDir, "tailordb", "User", parsedType("User"));
    const outside = addNamespace(tmpDir, "analyticsdb", "Account", parsedType("Account"));
    const link = path.join(parent.migrationsDir, "analyticsdb");
    fs.symlinkSync(outside.migrationsDir, link);
    outside.migrationsDir = link;

    const result = await runCommand(generateCommand, [
      "--init",
      "--yes",
      "--namespace",
      "tailordb",
    ]);

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ code: "MIGRATION_GENERATE_OPTIONS_CONFLICT" });
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
  });

  test("rejects --init --namespace combined with --data-only", async () => {
    addNamespace(tmpDir, "tailordb", "User", parsedType("User"));

    const result = await runCommand(generateCommand, [
      "--init",
      "--data-only",
      "--yes",
      "--namespace",
      "tailordb",
    ]);

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ code: "MIGRATION_GENERATE_OPTIONS_CONFLICT" });
  });

  test("rejects --namespace without --data-only or --init", async () => {
    addNamespace(tmpDir, "tailordb", "User", parsedType("User"));

    const result = await runCommand(generateCommand, ["--yes", "--namespace", "tailordb"]);

    expect(result.success).toBe(false);
    expect(String(result.error)).toContain(
      "`namespace` / `--namespace` can only be used together with `dataOnly` / `--data-only` or `init` / `--init`",
    );
  });
});

describe("tailordb migration generate --init", () => {
  test("keeps every namespace's migrations when a namespace's tables fail to load", async () => {
    const loaded = addNamespace(tmpDir, "tailordb", "User", parsedType("User"));
    const failing = addNamespace(tmpDir, "analyticsdb", "Account", parsedType("Account"));
    failing.loadError = new Error("Unexpected token in account.ts");

    const result = await runCommand(generateCommand, ["--init", "--yes"]);

    expect(result.success).toBe(false);
    expect(String(result.error)).toContain("Unexpected token in account.ts");
    expect(fs.existsSync(path.join(loaded.migrationsDir, "0000", "schema.json"))).toBe(true);
    expect(fs.existsSync(path.join(failing.migrationsDir, "0000", "schema.json"))).toBe(true);
  });

  test("keeps the target's migrations when its tables fail to load with --namespace", async () => {
    addNamespace(tmpDir, "tailordb", "User", parsedType("User"));
    const failing = addNamespace(tmpDir, "analyticsdb", "Account", parsedType("Account"));
    failing.loadError = new Error("Unexpected token in account.ts");

    const result = await runCommand(generateCommand, [
      "--init",
      "--yes",
      "--namespace",
      "analyticsdb",
    ]);

    expect(result.success).toBe(false);
    expect(String(result.error)).toContain("Unexpected token in account.ts");
    expect(fs.existsSync(path.join(failing.migrationsDir, "0000", "schema.json"))).toBe(true);
  });

  test("fails before asking for the deletion confirmation when the tables fail to load", async () => {
    const failing = addNamespace(tmpDir, "tailordb", "User", parsedType("User"));
    failing.loadError = new Error("Unexpected token in user.ts");
    vi.mocked(canPrompt).mockReturnValue(true);
    vi.mocked(prompt.confirm).mockResolvedValue(true);

    const result = await runCommand(generateCommand, ["--init"]);

    expect(result.success).toBe(false);
    expect(prompt.confirm).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(failing.migrationsDir, "0000", "schema.json"))).toBe(true);
  });

  test("rebuilds the baseline when the existing migration files are invalid", async () => {
    const entry = addNamespace(tmpDir, "tailordb", "User", parsedType("User"));
    fs.writeFileSync(path.join(entry.migrationsDir, "0000", "schema.json"), "{");

    const result = await runCommand(generateCommand, ["--init", "--yes"]);

    expect(result.success).toBe(true);
    const replayed = reconstructSnapshotFromMigrations(entry.migrationsDir);
    expect(replayed?.tables.User?.fields.name?.type).toBe("string");
  });
});

describe("tailordb migration generate declined confirmations", () => {
  beforeEach(() => {
    vi.mocked(canPrompt).mockReturnValue(true);
    vi.mocked(prompt.confirm).mockResolvedValue(false);
  });

  test("lists only the target namespace in the --init confirmation", async () => {
    const kept = addNamespace(tmpDir, "tailordb", "User", parsedType("User"));
    const reset = addNamespace(tmpDir, "analyticsdb", "Account", parsedType("Account"));
    using stderr = captureStderr();

    const result = await runCommand(generateCommand, ["--init", "--namespace", "analyticsdb"]);

    expect(result.error).toMatchObject({ code: "MIGRATION_GENERATE_CANCELLED" });
    expect(stderr.output).toContain(reset.migrationsDir);
    expect(stderr.output).not.toContain(kept.migrationsDir);
  });

  test("fails without deleting migrations when --init is declined", async () => {
    const ns = addNamespace(tmpDir, "tailordb", "User", parsedType("User"));

    const result = await runCommand(generateCommand, ["--init"]);

    expect(prompt.confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "Are you sure you want to delete these directories and start fresh?",
      }),
    );
    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ code: "MIGRATION_GENERATE_CANCELLED" });
    expect(fs.existsSync(path.join(ns.migrationsDir, "0000", "schema.json"))).toBe(true);
  });

  function withRequiredEmail(tableName: string): ReturnType<typeof parsedType> {
    const type = parsedType(tableName);
    type.fields.email = { name: "email", config: { type: "string", required: true } };
    return type;
  }

  test("succeeds without writing a migration when a breaking change is declined", async () => {
    const ns = addNamespace(tmpDir, "tailordb", "User", withRequiredEmail("User"));
    using stderr = captureStderr();

    const result = await runCommand(generateCommand, []);

    expect(prompt.confirm).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Continue generating migration?" }),
    );
    expect(result.success).toBe(true);
    expect(stderr.output).toContain("Skipped: tailordb");
    expect(fs.existsSync(path.join(ns.migrationsDir, "0001"))).toBe(false);
  });

  test("writes the other namespaces and reports the declined one as skipped", async () => {
    const declined = addNamespace(tmpDir, "tailordb", "User", withRequiredEmail("User"));
    const withNickname = parsedType("Event");
    withNickname.fields.nickname = {
      name: "nickname",
      config: { type: "string", required: false },
    };
    const accepted = addNamespace(tmpDir, "analyticsdb", "Event", withNickname);
    using _json = jsonMode();
    using stdout = captureStdout();
    using stderr = captureStderr();

    const result = await runCommand(generateCommand, []);

    expect(result.success).toBe(true);
    expect(stderr.output).toMatch(/Skipped: tailordb$/m);
    const acceptedDiffPath = path.join(accepted.migrationsDir, "0001", "diff.json");
    expect(JSON.parse(stdout.output)).toMatchObject({
      changed: true,
      skippedNamespaces: ["tailordb"],
      migrations: [{ namespace: "analyticsdb", diffPath: acceptedDiffPath }],
    });
    expect(fs.existsSync(path.join(declined.migrationsDir, "0001"))).toBe(false);
    expect(fs.existsSync(acceptedDiffPath)).toBe(true);
  });

  test("succeeds without writing anything when every namespace's breaking change is declined", async () => {
    const first = addNamespace(tmpDir, "tailordb", "User", withRequiredEmail("User"));
    const second = addNamespace(tmpDir, "analyticsdb", "Event", withRequiredEmail("Event"));
    using _json = jsonMode();
    using stdout = captureStdout();
    using stderr = captureStderr();

    const result = await runCommand(generateCommand, []);

    expect(result.success).toBe(true);
    expect(prompt.confirm).toHaveBeenCalledTimes(2);
    expect(stderr.output).toMatch(/Skipped: tailordb, analyticsdb$/m);
    expect(JSON.parse(stdout.output)).toEqual({
      changed: false,
      clearedNamespaces: [],
      skippedNamespaces: ["tailordb", "analyticsdb"],
      migrations: [],
    });
    expect(fs.readdirSync(first.migrationsDir)).toEqual(["0000"]);
    expect(fs.readdirSync(second.migrationsDir)).toEqual(["0000"]);
  });
});

describe("tailordb migration generate without an interactive terminal", () => {
  function withRequiredEmail(): ReturnType<typeof parsedType> {
    const type = parsedType("User");
    type.fields.email = { name: "email", config: { type: "string", required: true } };
    return type;
  }

  test.each([
    { name: "init deleting the migrations", argv: ["--init"], localType: () => parsedType("User") },
    { name: "a breaking change", argv: [], localType: withRequiredEmail },
  ])("fails with INTERACTIVE_PROMPT_REQUIRED on $name", async ({ argv, localType }) => {
    const entry = addNamespace(tmpDir, "tailordb", "User", localType());
    const stalePath = path.join(entry.migrationsDir, "0000", "stale.txt");
    fs.writeFileSync(stalePath, "");
    vi.mocked(prompt.confirm).mockRejectedValue(new CIPromptError());

    const result = await runCommand(generateCommand, argv);

    expect(errorToJson(result.error).error.code).toBe("INTERACTIVE_PROMPT_REQUIRED");
    expect(fs.existsSync(stalePath)).toBe(true);
    expect(fs.readdirSync(entry.migrationsDir)).toEqual(["0000"]);
  });
});

describe("tailordb migration generate in an interactive terminal with an editor configured", () => {
  beforeEach(() => {
    vi.stubEnv("EDITOR", "true");
    vi.mocked(canPrompt).mockReturnValue(true);
    vi.mocked(prompt.confirm).mockResolvedValue(true);
  });

  test("opens the script of a schema migration after writing it", async () => {
    const type = parsedType("User");
    type.fields.email = { name: "email", config: { type: "string", required: true } };
    const entry = addNamespace(tmpDir, "tailordb", "User", type);

    const result = await runCommand(generateCommand, []);

    expect(result.success).toBe(true);
    expect(openInConfiguredEditor).toHaveBeenCalledExactlyOnceWith(
      path.join(entry.migrationsDir, "0001", "migrate.ts"),
    );
  });

  test("leaves the scripts of a field conversion closed", async () => {
    const type = parsedType("User");
    type.fields.name = { ...type.fields.name!, config: { type: "integer", required: true } };
    addNamespace(tmpDir, "tailordb", "User", type);

    const result = await runCommand(generateCommand, ["--expand-contract", "User.name"]);

    expect(result.success).toBe(true);
    expect(openInConfiguredEditor).not.toHaveBeenCalled();
  });
});

describe("migrateGenerate()", () => {
  function withRequiredEmail(tableName: string): ReturnType<typeof parsedType> {
    const type = parsedType(tableName);
    type.fields.email = { name: "email", config: { type: "string", required: true } };
    return type;
  }

  function withNickname(tableName: string): ReturnType<typeof parsedType> {
    const type = parsedType(tableName);
    type.fields.nickname = { name: "nickname", config: { type: "string", required: false } };
    return type;
  }

  function withoutName(tableName: string): ReturnType<typeof parsedType> {
    const type = parsedType(tableName);
    delete type.fields.name;
    return type;
  }

  function retyped(tableName: string): ReturnType<typeof parsedType> {
    const type = parsedType(tableName);
    const field = type.fields.name!;
    type.fields.name = { ...field, config: { ...field.config, type: "integer" } };
    return type;
  }

  beforeEach(() => {
    vi.mocked(canPrompt).mockReturnValue(true);
    vi.mocked(prompt.confirm).mockResolvedValue(true);
  });

  test("rejects init without confirm before deleting anything", async () => {
    const entry = addNamespace(tmpDir, "tailordb", "User", parsedType("User"));
    const schemaPath = path.join(entry.migrationsDir, "0000", "schema.json");
    const before = fs.readFileSync(schemaPath, "utf8");

    const error = await generate({ init: true }).catch((failure: unknown) => failure);

    expect(error).toMatchObject({
      code: "MIGRATION_GENERATE_CONFIRMATION_REQUIRED",
      suggestion:
        "Pass `confirm`, a callback that receives each confirmation and returns whether to proceed.",
      context: {
        confirmations: [
          { type: "init", directories: [{ namespace: "tailordb", path: entry.migrationsDir }] },
        ],
      },
    });
    expect(fs.readFileSync(schemaPath, "utf8")).toBe(before);
    expect(prompt.confirm).not.toHaveBeenCalled();
  });

  test("rejects breaking changes in a later namespace without confirm before writing any namespace", async () => {
    const first = addNamespace(tmpDir, "tailordb", "User", withNickname("User"));
    const second = addNamespace(tmpDir, "analyticsdb", "Event", withRequiredEmail("Event"));

    const error = await generate({}).catch((failure: unknown) => failure);

    expect(error).toMatchObject({
      code: "MIGRATION_GENERATE_CONFIRMATION_REQUIRED",
      context: {
        confirmations: [
          {
            type: "breakingChanges",
            namespace: "analyticsdb",
            changes: [expect.objectContaining({ tableName: "Event", fieldName: "email" })],
          },
        ],
      },
    });
    expect(fs.readdirSync(first.migrationsDir)).toEqual(["0000"]);
    expect(fs.readdirSync(second.migrationsDir)).toEqual(["0000"]);
    expect(prompt.confirm).not.toHaveBeenCalled();
  });

  test("rejects an unsupported change without confirm before a later namespace's breaking changes", async () => {
    const first = addNamespace(tmpDir, "tailordb", "User", retyped("User"));
    const second = addNamespace(tmpDir, "analyticsdb", "Event", withRequiredEmail("Event"));

    const error = await generate({}).catch((failure: unknown) => failure);

    expect(error).toMatchObject({
      code: "MIGRATION_UNSUPPORTED_SCHEMA_CHANGE",
      context: { namespace: "tailordb" },
    });
    expect(fs.readdirSync(first.migrationsDir)).toEqual(["0000"]);
    expect(fs.readdirSync(second.migrationsDir)).toEqual(["0000"]);
  });

  test("asks confirm about each namespace's breaking changes and skips the declined one", async () => {
    const declined = addNamespace(tmpDir, "tailordb", "User", withRequiredEmail("User"));
    const accepted = addNamespace(tmpDir, "analyticsdb", "Event", withRequiredEmail("Event"));
    const confirm = vi.fn(
      (request: { type: string; namespace?: string }) => request.namespace === "analyticsdb",
    );

    const result = await generate({ confirm });

    expect(confirm.mock.calls).toEqual([
      [
        {
          type: "breakingChanges",
          namespace: "tailordb",
          changes: [expect.objectContaining({ tableName: "User", fieldName: "email" })],
        },
      ],
      [
        {
          type: "breakingChanges",
          namespace: "analyticsdb",
          changes: [expect.objectContaining({ tableName: "Event", fieldName: "email" })],
        },
      ],
    ]);
    expect(result.skippedNamespaces).toEqual(["tailordb"]);
    expectTypeOf(result).toEqualTypeOf<MigrateGenerateResult>();
    expect(fs.readdirSync(declined.migrationsDir)).toEqual(["0000"]);
    expect(fs.existsSync(path.join(accepted.migrationsDir, "0001", "migrate.ts"))).toBe(true);
  });

  test.each([
    {
      name: "a migration with a script",
      setup: () => addNamespace(tmpDir, "tailordb", "User", withRequiredEmail("User")),
      options: {},
    },
    {
      name: "a migration with data-loss warnings and no script",
      setup: () => addNamespace(tmpDir, "tailordb", "User", withoutName("User")),
      options: {},
    },
    {
      name: "a data-only migration",
      setup: () => addNamespace(tmpDir, "tailordb", "User", parsedType("User")),
      options: { dataOnly: true },
    },
    {
      name: "a new baseline",
      setup: () => addNamespace(tmpDir, "tailordb", "User", parsedType("User")),
      options: { init: true },
    },
  ])("writes $name without printing, asking, or opening an editor", async ({ setup, options }) => {
    vi.stubEnv("EDITOR", "true");
    setup();
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    const result = await generate({ ...options, confirm: () => true });

    expect(result.changed).toBe(true);
    expect(process.stderr.write).not.toHaveBeenCalled();
    expect(stdout).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    expect(prompt.confirm).not.toHaveBeenCalled();
    expect(prompt.text).not.toHaveBeenCalled();
    expect(openInConfiguredEditor).not.toHaveBeenCalled();
  });

  test("fails on a rename candidate instead of asking about it", async () => {
    addNamespace(tmpDir, "tailordb", "User", renamedType("User", "displayName"));

    const error = await generate({ confirm: () => true }).catch((failure: unknown) => failure);

    expect(error).toMatchObject({
      code: "MIGRATION_RENAME_UNRESOLVED",
      suggestion: expect.stringContaining(
        "`renames` entry such as { tableName, previousFieldName, fieldName }",
      ),
      context: {
        candidates: [{ namespace: "tailordb", label: "User.name", targets: ["displayName"] }],
      },
    });
    expect((error as { suggestion: string }).suggestion).not.toContain("--rename");
    expect(prompt.confirm).not.toHaveBeenCalled();
    expect(prompt.select).not.toHaveBeenCalled();
  });

  function uniqueRetyped(tableName: string): ReturnType<typeof parsedType> {
    const type = retyped(tableName);
    type.fields.name!.config.unique = true;
    return type;
  }

  test.each([
    {
      name: "a field it can convert",
      localTypes: () => ({ User: retyped("User") }),
      convertibleFields: ["User.name"],
      suggestion:
        "Convert User.name through a temporary field with `expandContracts` / `--expand-contract`.",
    },
    {
      name: "a field it cannot convert",
      localTypes: () => ({ User: uniqueRetyped("User") }),
      convertibleFields: [],
      suggestion: "Make the change in separate migrations through a temporary field.",
    },
    {
      name: "a field it can convert beside one it cannot",
      localTypes: () => ({ Account: uniqueRetyped("Account"), User: retyped("User") }),
      convertibleFields: ["User.name"],
      suggestion:
        "Convert User.name through a temporary field with `expandContracts` / `--expand-contract`. Make the other changes in separate migrations through a temporary field.",
    },
  ])(
    "names the remediation of an unsupported change to $name",
    async ({ localTypes, convertibleFields, suggestion }) => {
      const types = localTypes();
      const migrationsDir = path.join(tmpDir, "tailordb");
      writeInitialSchema(
        migrationsDir,
        Object.fromEntries(Object.keys(types).map((name) => [name, snapshotType(name)])),
      );
      state.namespaces.push({ namespace: "tailordb", migrationsDir, localTypes: types });

      const error = await generate({ confirm: () => true }).catch((failure: unknown) => failure);

      expect(error).toMatchObject({
        code: "MIGRATION_UNSUPPORTED_SCHEMA_CHANGE",
        suggestion,
        context: {
          namespace: "tailordb",
          changes: Object.keys(types).map((tableName) =>
            expect.objectContaining({ tableName, fieldName: "name" }),
          ),
          convertibleFields,
        },
      });
      expect(prompt.confirm).not.toHaveBeenCalled();
    },
  );

  test.each([
    {
      name: "a rename that mixes the keys of a table and a field rename",
      options: {
        renames: [
          {
            previousTableName: "Member",
            tableName: "User",
            previousFieldName: "name",
            fieldName: "fullName",
          },
        ],
      },
      option: "renames",
    },
    {
      name: "a rename with an empty field name",
      options: { renames: [{ tableName: "User", previousFieldName: "", fieldName: "fullName" }] },
      option: "renames",
    },
    {
      name: "a rename in the CLI's notation",
      options: { renames: ["User.name:fullName"] },
      option: "renames",
    },
    {
      name: "a nested member drop with an empty path",
      options: { drops: [{ tableName: "User", fieldName: "address", path: [] }] },
      option: "drops",
    },
    {
      name: "a conversion without a field",
      options: { expandContracts: [{ tableName: "User" }] },
      option: "expandContracts",
    },
  ])("rejects $name with OPTIONS_INVALID before writing", async ({ options, option }) => {
    const entry = addNamespace(tmpDir, "tailordb", "User", withoutName("User"));

    const error = await generate({
      ...(options as Parameters<typeof generate>[0]),
      confirm: () => true,
    }).catch((failure: unknown) => failure);

    expect(error).toMatchObject({
      code: "OPTIONS_INVALID",
      message: expect.stringContaining(`Each \`${option}\` entry must be`),
      context: { issues: [{ path: [option, 0], message: expect.any(String) }] },
    });
    expect(fs.existsSync(path.join(entry.migrationsDir, "0001"))).toBe(false);
  });

  test("names the init option in the remediation of a broken history", async () => {
    const entry = addNamespace(tmpDir, "tailordb", "User", withoutName("User"));
    await generate({ confirm: () => true });
    fs.renameSync(path.join(entry.migrationsDir, "0001"), path.join(entry.migrationsDir, "0002"));

    const error = await generate({ confirm: () => true }).catch((failure: unknown) => failure);

    expect(error).toMatchObject({
      code: "MIGRATION_FILES_INVALID",
      suggestion: expect.stringContaining("`init` / `--init`"),
    });
    expect((error as { suggestion: string }).suggestion).not.toContain("tailor tailordb migration");
  });

  test("reports each namespace's changes and the migrations it wrote", async () => {
    const scripted = addNamespace(tmpDir, "tailordb", "User", withRequiredEmail("User"));
    const warned = addNamespace(tmpDir, "analyticsdb", "Event", withoutName("Event"));
    const events: MigrateGenerateProgressEvent[] = [];

    await generate({ confirm: () => true, onProgress: (event) => events.push(event) });

    const file = (entry: TestNamespace, name: string) =>
      path.join(entry.migrationsDir, "0001", name);
    expect(events).toEqual([
      { type: "namespaceStarted", namespace: "tailordb" },
      { type: "namespaceStarted", namespace: "analyticsdb" },
      {
        type: "schemaChangesDetected",
        namespace: "tailordb",
        diff: expect.objectContaining({ namespace: "tailordb", hasBreakingChanges: true }),
      },
      {
        type: "migrationWritten",
        migration: {
          namespace: "tailordb",
          kind: "diff",
          migrationNumber: 1,
          schemaPath: null,
          diffPath: file(scripted, "diff.json"),
          migratePath: file(scripted, "migrate.ts"),
          dbTypesPath: file(scripted, "db.ts"),
          pgliteSchemaPath: file(scripted, "db.pglite.ts"),
          pgliteSchemaError: null,
        },
        warnings: [],
      },
      {
        type: "schemaChangesDetected",
        namespace: "analyticsdb",
        diff: expect.objectContaining({ namespace: "analyticsdb", hasWarnings: true }),
      },
      {
        type: "migrationWritten",
        migration: expect.objectContaining({
          namespace: "analyticsdb",
          kind: "diff",
          diffPath: file(warned, "diff.json"),
          migratePath: null,
          dataLossWarnings: [expect.objectContaining({ tableName: "Event", fieldName: "name" })],
        }),
        warnings: [expect.objectContaining({ tableName: "Event", fieldName: "name" })],
      },
    ]);
  });

  test("writes every namespace's migration when onProgress throws, and warns about it", async () => {
    const first = addNamespace(tmpDir, "tailordb", "User", withoutName("User"));
    const second = addNamespace(tmpDir, "analyticsdb", "Event", withoutName("Event"));
    using stderr = captureStderr();

    await generate({
      confirm: () => true,
      onProgress: () => {
        throw new Error("listener failed");
      },
    });

    for (const entry of [first, second]) {
      expect(fs.existsSync(path.join(entry.migrationsDir, "0001", "diff.json"))).toBe(true);
    }
    expect(stderr.output).toContain("A progress listener failed: listener failed");
  });

  test.each([
    {
      name: "no namespace has migrations",
      setup: () => {},
      options: {},
      types: ["noMigrationNamespaces"],
    },
    {
      name: "the schema is unchanged",
      setup: () => addNamespace(tmpDir, "tailordb", "User", parsedType("User")),
      options: {},
      types: ["namespaceStarted", "noSchemaChanges"],
    },
    {
      name: "a namespace has no TailorDB service",
      setup: () => {
        addNamespace(tmpDir, "tailordb", "User", parsedType("User"));
        state.namespaces.push({
          namespace: "ghostdb",
          migrationsDir: path.join(tmpDir, "ghostdb"),
          localTypes: {},
          noService: true,
        });
      },
      options: {},
      types: ["namespaceStarted", "namespaceStarted", "serviceNotFound", "noSchemaChanges"],
    },
    {
      name: "a breaking change is declined",
      setup: () => addNamespace(tmpDir, "tailordb", "User", withRequiredEmail("User")),
      options: { confirm: () => false },
      types: ["namespaceStarted", "schemaChangesDetected", "namespaceSkipped"],
    },
    {
      name: "a field change is unsupported",
      setup: () => addNamespace(tmpDir, "tailordb", "User", retyped("User")),
      options: {},
      types: ["namespaceStarted", "schemaChangesDetected", "unsupportedChangesDetected"],
    },
    {
      name: "a data-only migration finds pending schema changes",
      setup: () => addNamespace(tmpDir, "tailordb", "User", withoutName("User")),
      options: { dataOnly: true },
      types: ["namespaceStarted", "schemaChangesPending"],
    },
  ])("reports progress when $name", async ({ setup, options, types }) => {
    setup();
    const events: MigrateGenerateProgressEvent[] = [];

    await generate({
      confirm: () => true,
      ...options,
      onProgress: (event) => events.push(event),
    }).catch(() => undefined);

    expect(events.map(({ type }) => type)).toEqual(types);
  });

  test("reports the directories init deletes and the baseline it writes", async () => {
    const entry = addNamespace(tmpDir, "tailordb", "User", parsedType("User"));
    const events: MigrateGenerateProgressEvent[] = [];

    await generate({
      init: true,
      confirm: () => true,
      onProgress: (event) => events.push(event),
    });

    expect(events).toEqual([
      { type: "namespaceStarted", namespace: "tailordb" },
      { type: "migrationDirectoryDeleted", namespace: "tailordb", path: entry.migrationsDir },
      { type: "migrationDirectoriesCleared", namespaces: ["tailordb"] },
      {
        type: "baselineWritten",
        migration: expect.objectContaining({
          namespace: "tailordb",
          kind: "initial",
          schemaPath: path.join(entry.migrationsDir, "0000", "schema.json"),
        }),
        tableCount: 1,
      },
    ]);
  });

  test("reports both migrations of a field conversion together, with its data-loss warnings on the contract", async () => {
    const migrationsDir = path.join(tmpDir, "tailordb");
    writeInitialSchema(migrationsDir, {
      User: snapshotType("User"),
      Event: snapshotType("Event"),
    });
    state.namespaces.push({
      namespace: "tailordb",
      migrationsDir,
      localTypes: { User: retyped("User") },
    });
    const events: MigrateGenerateProgressEvent[] = [];

    const result = await generate({
      expandContracts: [{ tableName: "User", fieldName: "name" }],
      confirm: () => true,
      onProgress: (event) => events.push(event),
    });

    const warnings = [expect.objectContaining({ tableName: "Event" })];
    expect(events).toEqual([
      { type: "namespaceStarted", namespace: "tailordb" },
      {
        type: "schemaChangesDetected",
        namespace: "tailordb",
        diff: expect.objectContaining({ namespace: "tailordb" }),
      },
      {
        type: "conversionWritten",
        expand: expect.objectContaining({ kind: "expand", migrationNumber: 1 }),
        contract: expect.objectContaining({ kind: "contract", migrationNumber: 2 }),
        fields: ["User.name"],
        warnings,
      },
    ]);
    expect(
      result.migrations.map(({ kind, dataLossWarnings }) => ({ kind, dataLossWarnings })),
    ).toEqual([
      { kind: "expand", dataLossWarnings: undefined },
      { kind: "contract", dataLossWarnings: warnings },
    ]);
  });
});

describe("tailordb migration generate at the last migration number", () => {
  function userWithoutName(): ReturnType<typeof parsedType> {
    const type = parsedType("User");
    delete type.fields.name;
    return type;
  }

  afterEach(() => {
    vi.mocked(getNextMigrationNumber).mockReset();
  });

  test("writes migration 9999", async () => {
    const entry = addNamespace(tmpDir, "tailordb", "User", userWithoutName());
    vi.mocked(getNextMigrationNumber).mockReturnValue(9999);

    const result = await runCommand(generateCommand, ["--yes"]);

    expect(result.success).toBe(true);
    expect(fs.existsSync(path.join(entry.migrationsDir, "9999", "diff.json"))).toBe(true);
  });

  test("fails without writing a migration after 9999", async () => {
    const entry = addNamespace(tmpDir, "tailordb", "User", userWithoutName());
    vi.mocked(getNextMigrationNumber).mockReturnValue(10000);

    const result = await runCommand(generateCommand, ["--yes"]);

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({
      code: "MIGRATION_NUMBER_EXHAUSTED",
      message: 'Namespace "tailordb" has reached migration 9999, the last number available.',
      suggestion: expect.stringContaining(
        "`tailor tailordb migration rebaseline --namespace tailordb`",
      ),
    });
    expect(fs.readdirSync(entry.migrationsDir)).toEqual(["0000"]);
  });

  test("includes the active --config in the re-baseline command", async () => {
    addNamespace(tmpDir, "tailordb", "User", userWithoutName());
    vi.mocked(getNextMigrationNumber).mockReturnValue(10000);

    const result = await runCommand(generateCommand, ["--yes", "--config", "custom.config.ts"]);

    expect(result.error).toMatchObject({
      suggestion: expect.stringContaining(
        "`tailor tailordb migration rebaseline --namespace tailordb --config=custom.config.ts`",
      ),
    });
  });

  test("includes the env files of the run in the re-baseline command", async () => {
    addNamespace(tmpDir, "tailordb", "User", userWithoutName());
    vi.mocked(getNextMigrationNumber).mockReturnValue(10000);
    using _argv = tailorArgv(["tailordb", "migration", "generate", "-e", ".env"]);

    const result = await runCommand(generateCommand, ["--yes"]);

    expect(result.error).toMatchObject({
      suggestion: expect.stringContaining(
        `\`tailor tailordb migration rebaseline --namespace tailordb --env-file=${path.resolve(".env")}\``,
      ),
    });
  });

  test("writes no namespace when a later one has no number left", async () => {
    const first = addNamespace(tmpDir, "tailordb", "User", userWithoutName());
    const accountWithoutName = parsedType("Account");
    delete accountWithoutName.fields.name;
    const exhausted = addNamespace(tmpDir, "analyticsdb", "Account", accountWithoutName);
    vi.mocked(getNextMigrationNumber).mockImplementation((migrationsDir) =>
      migrationsDir === exhausted.migrationsDir ? 10000 : 1,
    );

    const result = await runCommand(generateCommand, ["--yes"]);

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({
      code: "MIGRATION_NUMBER_EXHAUSTED",
      suggestion: expect.not.stringContaining("--namespace tailordb"),
      context: { namespaces: ["analyticsdb"] },
    });
    expect(fs.readdirSync(first.migrationsDir)).toEqual(["0000"]);
    expect(fs.readdirSync(exhausted.migrationsDir)).toEqual(["0000"]);
  });

  test("fails without writing a data-only migration after 9999", async () => {
    const entry = addNamespace(tmpDir, "tailordb", "User", parsedType("User"));
    vi.mocked(getNextMigrationNumber).mockReturnValue(10000);

    const result = await runCommand(generateCommand, ["--data-only", "--yes"]);

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({
      code: "MIGRATION_NUMBER_EXHAUSTED",
      suggestion: expect.stringContaining(
        "`tailor tailordb migration rebaseline --namespace tailordb`",
      ),
    });
    expect(fs.readdirSync(entry.migrationsDir)).toEqual(["0000"]);
  });

  test("writes no namespace when a field conversion would need 9999 and 10000", async () => {
    const first = addNamespace(tmpDir, "tailordb", "User", userWithoutName());
    const retyped = parsedType("Account");
    const field = retyped.fields.name!;
    retyped.fields.name = { ...field, config: { ...field.config, type: "integer" } };
    const converting = addNamespace(tmpDir, "analyticsdb", "Account", retyped);
    vi.mocked(getNextMigrationNumber).mockImplementation((migrationsDir) =>
      migrationsDir === converting.migrationsDir ? 9999 : 1,
    );

    const result = await runCommand(generateCommand, [
      "--yes",
      "--expand-contract",
      "Account.name",
    ]);

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({
      code: "MIGRATION_NUMBER_EXHAUSTED",
      message:
        'Namespace "analyticsdb" needs two migration numbers to convert a field type, and 9999 is the last one available.',
      suggestion: expect.stringContaining(
        "`tailor tailordb migration rebaseline --namespace analyticsdb`",
      ),
      context: { namespaces: ["analyticsdb"] },
    });
    expect(fs.readdirSync(first.migrationsDir)).toEqual(["0000"]);
    expect(fs.readdirSync(converting.migrationsDir)).toEqual(["0000"]);
  });
});

describe("tailordb migration generate JSON output", () => {
  function migrationFile(entry: TestNamespace, number: string, name: string): string {
    return path.join(entry.migrationsDir, number, name);
  }

  test("prints the generated migration", async () => {
    const userWithoutName = parsedType("User");
    delete userWithoutName.fields.name;
    const entry = addNamespace(tmpDir, "tailordb", "User", userWithoutName);
    using _json = jsonMode();
    using stdout = captureStdout();

    const result = await runCommand(generateCommand, ["--yes"]);

    expect(result.success).toBe(true);
    expect(JSON.parse(stdout.output)).toEqual({
      changed: true,
      clearedNamespaces: [],
      skippedNamespaces: [],
      migrations: [
        {
          namespace: "tailordb",
          kind: "diff",
          migrationNumber: 1,
          schemaPath: null,
          diffPath: migrationFile(entry, "0001", "diff.json"),
          migratePath: null,
          dbTypesPath: null,
          pgliteSchemaPath: null,
          pgliteSchemaError: null,
          dataLossWarnings: [
            {
              tableName: "User",
              fieldName: "name",
              reason:
                "Field removed (existing data will no longer be accessible through the schema)",
            },
          ],
        },
      ],
    });
  });

  test("returns the warnings it reported in the result and the JSON output", async () => {
    addNamespace(tmpDir, "tailordb", "User", parsedType("User"));
    const warning = {
      type: "envValueLooksLikeCredential",
      message: "env.TOKEN looks like a randomly generated credential.",
      context: { path: "env.TOKEN", configPath: "tailor.config.ts" },
    } as const;
    const loadWarning = async () => {
      reportWarning(warning);
      return loadTestConfig();
    };
    vi.mocked(loadConfigFile)
      .mockImplementationOnce(loadWarning)
      .mockImplementationOnce(loadWarning);
    using _json = jsonMode();
    using stdout = captureStdout();

    const result = await generate({});
    await runCommand(generateCommand, ["--yes"]);

    expect(result.warnings).toEqual([warning]);
    expect(JSON.parse(stdout.output)).toEqual(expect.objectContaining({ warnings: [warning] }));
  });

  test("reports no change when the schema matches the last migration", async () => {
    addNamespace(tmpDir, "tailordb", "User", parsedType("User"));
    using _json = jsonMode();
    using stdout = captureStdout();

    const result = await runCommand(generateCommand, ["--yes"]);

    expect(result.success).toBe(true);
    expect(JSON.parse(stdout.output)).toEqual({
      changed: false,
      clearedNamespaces: [],
      skippedNamespaces: [],
      migrations: [],
    });
  });

  test("reports no change when no namespace has migrations configured", async () => {
    using _json = jsonMode();
    using stdout = captureStdout();

    const result = await runCommand(generateCommand, ["--yes"]);

    expect(result.success).toBe(true);
    expect(JSON.parse(stdout.output)).toEqual({
      changed: false,
      clearedNamespaces: [],
      skippedNamespaces: [],
      migrations: [],
    });
  });

  test("prints the cleared directory and the new baseline with --init", async () => {
    const entry = addNamespace(tmpDir, "tailordb", "User", parsedType("User"));
    using _json = jsonMode();
    using stdout = captureStdout();

    const result = await runCommand(generateCommand, ["--init", "--yes"]);

    expect(result.success).toBe(true);
    expect(JSON.parse(stdout.output)).toEqual({
      changed: true,
      clearedNamespaces: ["tailordb"],
      skippedNamespaces: [],
      migrations: [
        {
          namespace: "tailordb",
          kind: "initial",
          migrationNumber: 0,
          schemaPath: migrationFile(entry, "0000", "schema.json"),
          diffPath: null,
          migratePath: null,
          dbTypesPath: null,
          pgliteSchemaPath: null,
          pgliteSchemaError: null,
        },
      ],
    });
  });

  test("prints both migrations of a field conversion", async () => {
    const parsed = parsedType("User");
    const field = parsed.fields.name!;
    parsed.fields.name = { ...field, config: { ...field.config, array: true } };
    const entry = addNamespace(tmpDir, "tailordb", "User", parsed);
    using _json = jsonMode();
    using stdout = captureStdout();

    const result = await runCommand(generateCommand, ["--yes", "--expand-contract", "User.name"]);

    expect(result.success).toBe(true);
    expect(JSON.parse(stdout.output)).toEqual({
      changed: true,
      clearedNamespaces: [],
      skippedNamespaces: [],
      migrations: ["0001", "0002"].map((number) => ({
        namespace: "tailordb",
        kind: number === "0001" ? "expand" : "contract",
        migrationNumber: Number(number),
        schemaPath: null,
        diffPath: migrationFile(entry, number, "diff.json"),
        migratePath: migrationFile(entry, number, "migrate.ts"),
        dbTypesPath: migrationFile(entry, number, "db.ts"),
        pgliteSchemaPath: migrationFile(entry, number, "db.pglite.ts"),
        pgliteSchemaError: null,
      })),
    });
  });

  test("prints a data-only migration without opening the configured editor", async () => {
    vi.stubEnv("EDITOR", "true");
    const entry = addNamespace(tmpDir, "tailordb", "User", parsedType("User"));
    using _json = jsonMode();
    using stdout = captureStdout();

    const result = await runCommand(generateCommand, ["--data-only", "--yes"]);

    expect(result.success).toBe(true);
    expect(JSON.parse(stdout.output)).toEqual({
      changed: true,
      clearedNamespaces: [],
      skippedNamespaces: [],
      migrations: [
        {
          namespace: "tailordb",
          kind: "dataOnly",
          migrationNumber: 1,
          schemaPath: null,
          diffPath: migrationFile(entry, "0001", "diff.json"),
          migratePath: migrationFile(entry, "0001", "migrate.ts"),
          dbTypesPath: migrationFile(entry, "0001", "db.ts"),
          pgliteSchemaPath: migrationFile(entry, "0001", "db.pglite.ts"),
          pgliteSchemaError: null,
        },
      ],
    });
    const stderr = vi
      .mocked(process.stderr.write)
      .mock.calls.map(([chunk]) => String(chunk))
      .join("");
    expect(stderr).not.toContain("Opening migrate.ts");
  });
});
