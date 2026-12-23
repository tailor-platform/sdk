/**
 * Generate command for TailorDB migrations
 *
 * Generates migration files based on local schema snapshots:
 * - First run: Creates initial schema snapshot (0000/schema.json)
 * - Subsequent runs: Creates diff from previous snapshot (0001/diff.json, etc.)
 */

import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import { arg } from "@politty/zod";
import * as path from "pathe";
import { z } from "zod";
import { configArg, confirmationArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { parseOptions } from "#/cli/args/parse-options";
import { configOf, defineConfigFileServices } from "#/cli/config/config-file";
import { loadConfigFile } from "#/cli/config/config-loader";
import { CLIError } from "#/cli/errors/errors";
import { type CLIWarning, withCollectedWarnings } from "#/cli/errors/warnings";
import { loadTailorDBTypes } from "#/cli/services/project-loader";
import {
  getNamespacesWithMigrations,
  type NamespaceWithMigrations,
} from "#/cli/tailordb/migrate/config";
import {
  formatMigrationDiff,
  formatBreakingChanges,
  formatDiffSummary,
  formatWarnings,
  hasChanges,
  type BreakingChangeInfo,
  type MigrationDiff,
  type WarningChangeInfo,
} from "#/cli/tailordb/migrate/diff-calculator";
import {
  canConvertField,
  fieldKey,
  getExpandContractEligibility,
  isExpandContractCandidate,
  planExpandContract,
  type ExpandContractPlan,
} from "#/cli/tailordb/migrate/expand-contract";
import { formatFieldShape, hasFieldShapeChange } from "#/cli/tailordb/migrate/field-type-change";
import { formatMigrationScriptHint, formatRebaselineHint } from "#/cli/tailordb/migrate/hints";
import {
  dropSpecApplies,
  findNestedMemberRenameCandidates,
  findRenameCandidates,
  findTypeRenameCandidates,
  nestedMemberDropSpecApplies,
  nestedMemberRenameSpecApplies,
  formatDropSpec,
  formatRenameSpec,
  parseDropOption,
  parseExpandContractOption,
  parseNestedMemberDropOption,
  parseNestedMemberRenameOption,
  parseRenameOption,
  parseTypeDropOption,
  parseTypeRenameOption,
  renameSpecApplies,
  typeDropSpecApplies,
  typeRenameSpecApplies,
  RENAMES_OPTION,
  type DropSpec,
  type FieldDropSpec,
  type FieldExpandContractSpec,
  type FieldRenameSpec,
  type NestedMemberDropSpec,
  type NestedMemberRenameSpec,
  type RenameSpec,
  type TypeDropSpec,
  type TypeRenameCandidate,
  type TypeRenameSpec,
} from "#/cli/tailordb/migrate/rename-detection";
import {
  buildExpandDiff,
  buildIntermediateSnapshot,
  createSnapshotFromLocalTypes,
  reconstructSnapshotFromMigrations,
  compareSnapshots,
  getNextMigrationNumber,
  assertValidMigrationFiles,
  formatInitCommandHint,
  formatMigrationNumber,
  INITIAL_SCHEMA_NUMBER,
  MAX_MIGRATION_NUMBER,
  type InitHintTarget,
  type NormalizedSchemaSnapshot,
  type SchemaSnapshot,
  type SnapshotFieldConfig,
} from "#/cli/tailordb/migrate/snapshot";
import { logBetaWarning } from "#/cli/ui/beta";
import { getConfiguredEditorCommand, openInConfiguredEditor } from "#/cli/ui/editor";
import { logger, styles } from "#/cli/ui/logger";
import { printMutationResult } from "#/cli/ui/mutation-result";
import { guardProgressListener } from "#/cli/ui/progress-listener";
import { canPrompt, prompt } from "#/cli/ui/prompt";
import { assertDefined } from "#/utils/assert";
import { collectForeignKeyTargets } from "#/utils/foreign-key-targets";
import {
  resolveMigrationRuntimeModes,
  type MigrationRuntimeModes,
} from "./pglite-schema-generator";
import { markMigrationScriptSkipped, resolveTargetNamespace } from "./script";
import {
  generateSchemaFile,
  generateDiffFiles,
  generateDataOnlyMigrationFiles,
} from "./template-generator";

/** **Beta:** This API may change in future releases. */
export interface GenerateOptions {
  configPath?: string | undefined;
  name?: string | undefined;
  /**
   * Delete the existing migrations and write a new baseline from the local tables, for every
   * namespace with migrations configured or only `namespace`. `confirm` is asked before deleting.
   */
  init?: boolean | undefined;
  /** Create a migration with no schema changes that exists to run a migration script. */
  dataOnly?: boolean | undefined;
  /** Namespace targeted by `dataOnly`, or the only namespace `init` resets. */
  namespace?: string | undefined;
  /**
   * Renames of fields, tables, or nested members to record instead of a removal and an addition
   * (`--rename` in the CLI).
   */
  renames?: RenameSpec[] | undefined;
  /**
   * Removals of fields, tables, or nested members that are not renames (`--drop` in the CLI). A
   * removal that could be a rename fails the call unless `renames` or `drops` names it.
   */
  drops?: DropSpec[] | undefined;
  /** Fields whose type change is converted through a temporary field in two migrations (`--expand-contract` in the CLI). */
  expandContracts?: FieldExpandContractSpec[] | undefined;
  /**
   * Answers each {@link MigrateGenerateConfirmation} the call needs before it deletes or writes
   * migrations. Without it, a call that needs one rejects with
   * `MIGRATION_GENERATE_CONFIRMATION_REQUIRED` before writing anything.
   */
  confirm?: ((request: MigrateGenerateConfirmation) => boolean | Promise<boolean>) | undefined;
  /**
   * Receives each {@link MigrateGenerateProgressEvent} while the call runs. A promise it returns is
   * not awaited. An error it throws, or a rejection of that promise, is logged as a warning, once per
   * call, and does not change what the call does or returns.
   */
  onProgress?: ((event: MigrateGenerateProgressEvent) => void) | undefined;
}

/**
 * **Beta:** A confirmation `migrateGenerate()` asks through `confirm`, discriminated by `type`:
 * - `init`: `init` is about to delete the migration directories in `directories`. Answering `false`
 *   rejects with `MIGRATION_GENERATE_CANCELLED` and deletes nothing.
 * - `breakingChanges`: the migration of `namespace` carries the breaking changes in `changes`.
 *   Answering `false` skips the namespace, which the result lists in `skippedNamespaces`.
 */
export type MigrateGenerateConfirmation =
  | { type: "init"; directories: { namespace: string; path: string }[] }
  | { type: "breakingChanges"; namespace: string; changes: BreakingChangeInfo[] };

/**
 * **Beta:** What `migrateGenerate()` reports while it runs, discriminated by `type`:
 * - `noMigrationNamespaces`: no TailorDB namespace has migrations configured, so nothing is generated.
 * - `namespaceStarted`: the tables of `namespace` are about to load.
 * - `serviceNotFound`: no TailorDB service defines `namespace`, so it is left out.
 * - `migrationDirectoryDeleted`: `init` deleted the migration directory of `namespace` at `path`.
 * - `migrationDirectoriesCleared`: `init` finished deleting; `namespaces` lists the namespaces whose
 *   directory it deleted, empty when none existed.
 * - `noSchemaChanges`: the tables of `namespace` match its last migration.
 * - `schemaChangesDetected`: `diff` holds the changes of `namespace` since its last migration, with
 *   the renames applied, before any confirmation about them.
 * - `unsupportedChangesDetected`: `changes` of `namespace` cannot be applied by a migration, and the
 *   call rejects with `MIGRATION_UNSUPPORTED_SCHEMA_CHANGE`; `expandContracts` can convert the
 *   fields in `convertibleFields`.
 * - `namespaceSkipped`: `confirm` declined the breaking changes of `namespace`.
 * - `baselineWritten`: the baseline `migration` was written with `tableCount` tables.
 * - `migrationWritten`: `migration` was written; `warnings` lists its changes that can lose data.
 * - `conversionWritten`: the `expand` and `contract` migrations converting `fields` were written;
 *   `warnings` lists the changes that can lose data.
 * - `schemaChangesPending`: `dataOnly` found the changes in `diff` that no migration records, and
 *   the call rejects with `MIGRATION_SCHEMA_CHANGES_PENDING`.
 */
export type MigrateGenerateProgressEvent =
  | { type: "noMigrationNamespaces" }
  | { type: "namespaceStarted"; namespace: string }
  | { type: "serviceNotFound"; namespace: string }
  | { type: "migrationDirectoryDeleted"; namespace: string; path: string }
  | { type: "migrationDirectoriesCleared"; namespaces: string[] }
  | { type: "noSchemaChanges"; namespace: string }
  | { type: "schemaChangesDetected"; namespace: string; diff: MigrationDiff }
  | {
      type: "unsupportedChangesDetected";
      namespace: string;
      changes: BreakingChangeInfo[];
      convertibleFields: string[];
    }
  | { type: "namespaceSkipped"; namespace: string }
  | { type: "baselineWritten"; migration: GeneratedMigration; tableCount: number }
  | { type: "migrationWritten"; migration: GeneratedMigration; warnings: WarningChangeInfo[] }
  | {
      type: "conversionWritten";
      expand: GeneratedMigration;
      contract: GeneratedMigration;
      fields: string[];
      warnings: WarningChangeInfo[];
    }
  | { type: "schemaChangesPending"; namespace: string; diff: MigrationDiff };

/** A removed table, field, or nested member whose rename the CLI asks about. */
interface RenameChoice {
  /** Removed item, as `Table`, `Table.field`, or `Table.field.member`. */
  label: string;
  oldName: string;
  kind: "table" | "field" | "member";
  /** Added siblings it may have been renamed to. */
  targets: string[];
}

/** A field type change the CLI offers to convert through a temporary field. */
interface FieldConversionOffer {
  tableName: string;
  fieldName: string;
  before: SnapshotFieldConfig;
  after: SnapshotFieldConfig;
}

/** A migration written with data-loss warnings and no script. */
interface NoScriptMigration {
  namespace: string;
  migrationsDir: string;
  migrationNumber: number;
}

/** Questions and wording only the CLI supplies; without a hook, the call takes its non-interactive path. */
interface GenerateHooks {
  /** Returns the target a removed item was renamed to, or undefined for a removal. */
  chooseRename?: ((choice: RenameChoice) => Promise<string | undefined>) | undefined;
  /** Returns whether to convert the field through two migrations. */
  offerConversion?: ((offer: FieldConversionOffer) => Promise<boolean>) | undefined;
  /** Runs after a migration with data-loss warnings and no script is written. */
  acknowledgeNoScript?: ((migration: NoScriptMigration) => Promise<void>) | undefined;
  /** Names recreating the baseline in the remediation of a broken migration history. */
  formatInitHint?: ((target: InitHintTarget) => string) | undefined;
  /** Names how to settle a possible rename in the remediation of an unresolved one. */
  renameHint?: string | undefined;
}

const RENAME_SPEC_HINT =
  "Re-run with a `renames` entry such as { tableName, previousFieldName, fieldName } (field), { previousTableName, tableName } (table), or { tableName, fieldName, previousPath, path } (nested member) to record a rename and scaffold a data copy script, or a `drops` entry such as { tableName, fieldName }, { tableName }, or { tableName, fieldName, path } to confirm the removal.";

const RENAME_FLAG_HINT =
  'Re-run with --rename "Table.oldField:newField" (field), "OldTable:NewTable" (table), or "Table.field.oldMember:newMember" (nested member) to record a rename and scaffold a data copy script, or --drop "Table.field", "Table", or "Table.field.member" to confirm the removal.';

const specName = z.string().min(1);
const memberPath = z.array(specName).min(1);

/**
 * Schema of one entry of a spec list, failing with a single message for the entry
 * @param shapes - Schemas of the entry's forms
 * @param message - Message of an entry that matches none of them
 * @returns The entry schema
 */
function specEntry<S>(shapes: readonly z.ZodType<S>[], message: string) {
  return z.custom<S>((value) => shapes.some((shape) => shape.safeParse(value).success), {
    error: message,
  });
}

const specOptionsSchema = z.strictObject({
  renames: z
    .array(
      specEntry<RenameSpec>(
        [
          z.strictObject({ tableName: specName, previousFieldName: specName, fieldName: specName }),
          z.strictObject({ previousTableName: specName, tableName: specName }),
          z.strictObject({
            tableName: specName,
            fieldName: specName,
            previousPath: memberPath,
            path: memberPath,
          }),
        ],
        "Each `renames` entry must be { tableName, previousFieldName, fieldName }, { previousTableName, tableName }, or { tableName, fieldName, previousPath, path }, with no empty name or path.",
      ),
    )
    .optional(),
  drops: z
    .array(
      specEntry<DropSpec>(
        [
          z.strictObject({ tableName: specName, fieldName: specName }),
          z.strictObject({ tableName: specName }),
          z.strictObject({ tableName: specName, fieldName: specName, path: memberPath }),
        ],
        "Each `drops` entry must be { tableName, fieldName }, { tableName }, or { tableName, fieldName, path }, with no empty name or path.",
      ),
    )
    .optional(),
  expandContracts: z
    .array(
      specEntry<FieldExpandContractSpec>(
        [z.strictObject({ tableName: specName, fieldName: specName })],
        "Each `expandContracts` entry must be { tableName, fieldName }, with no empty name.",
      ),
    )
    .optional(),
});

const DROPS_OPTION = "`drops` / `--drop`";
const EXPAND_CONTRACTS_OPTION = "`expandContracts` / `--expand-contract`";
const INIT_OPTION = "`init` / `--init`";
const DATA_ONLY_OPTION = "`dataOnly` / `--data-only`";
const NAMESPACE_OPTION = "`namespace` / `--namespace`";

/**
 * Build the safety-critical manual migration guidance for unsupported changes.
 * @returns Lines to write through the CLI logger
 */
export function getUnsupportedMigrationHintLines(): string[] {
  return [
    "These changes require a manual 3-step migration process:",
    "  Migration 1: Add an optional temporary field with the desired structure",
    "               If the old field is required, make the old field optional",
    "               For each non-null old value, copy and convert it to the temporary field",
    "               and set the old field to null in the same update",
    "               Verify every old value is null before continuing",
    "  Migration 2: Remove the old field",
    "  Migration 3: Add the field with the original name and new structure,",
    "               migrate data from the temporary field, then remove it",
    "  Important: Reusing the name while stored old values remain can make subsequent reads fail",
  ];
}

function assertNoNestedNamespaceMigrations(
  target: NamespaceWithMigrations,
  all: NamespaceWithMigrations[],
): void {
  const realPath = (dir: string) => (fs.existsSync(dir) ? fs.realpathSync(dir) : dir);
  const isInside = (parent: string, child: string) =>
    path.relative(parent, child).split("/")[0] !== "..";
  const targetDir = realPath(target.migrationsDir);
  const nested = all.filter(
    ({ namespace, migrationsDir }) =>
      namespace !== target.namespace &&
      (isInside(target.migrationsDir, migrationsDir) ||
        isInside(targetDir, realPath(migrationsDir))),
  );
  if (nested.length === 0) return;
  throw CLIError({
    code: "MIGRATION_GENERATE_OPTIONS_CONFLICT",
    message: `${INIT_OPTION} with ${NAMESPACE_OPTION} ${target.namespace} would also delete the migrations of ${nested.map(({ namespace }) => namespace).join(", ")}, whose directories are inside ${target.migrationsDir}.`,
    suggestion: `Use ${INIT_OPTION} without ${NAMESPACE_OPTION}, or move the nested migration directories out.`,
    command: "tailordb migration generate",
  });
}

/**
 * The migration directories of the namespaces that exist on disk.
 * @param {readonly NamespaceWithMigrations[]} namespaces - Namespaces with migrations
 * @returns {{ namespace: string; path: string }[]} Each existing directory with its namespace
 */
function existingMigrationDirectories(
  namespaces: readonly NamespaceWithMigrations[],
): { namespace: string; path: string }[] {
  return namespaces
    .filter(({ migrationsDir }) => fs.existsSync(migrationsDir))
    .map(({ namespace, migrationsDir }) => ({ namespace, path: migrationsDir }));
}

/**
 * The error for a call that needs confirmations but has no `confirm`.
 * @param {MigrateGenerateConfirmation[]} confirmations - What the call would have asked
 * @returns {CLIError} The error to throw
 */
function confirmationRequiredError(confirmations: MigrateGenerateConfirmation[]): CLIError {
  const needs = confirmations.map((confirmation) =>
    confirmation.type === "init"
      ? `Deleting the migration directories of ${confirmation.directories.map(({ namespace }) => namespace).join(", ")} needs confirmation.`
      : `The breaking changes of namespace "${confirmation.namespace}" need confirmation.`,
  );
  return CLIError({
    code: "MIGRATION_GENERATE_CONFIRMATION_REQUIRED",
    message: needs.join("\n"),
    suggestion:
      "Pass `confirm`, a callback that receives each confirmation and returns whether to proceed.",
    context: {
      confirmations: confirmations.map((confirmation) =>
        confirmation.type === "init"
          ? confirmation
          : { ...confirmation, changes: confirmation.changes.map((change) => ({ ...change })) },
      ),
    },
  });
}

/**
 * Ask `confirm`, or fail when the call has none.
 * @param {GenerateOptions["confirm"]} confirm - The caller's answer to each confirmation
 * @param {MigrateGenerateConfirmation} request - The confirmation needed
 * @returns {Promise<boolean>} Whether to proceed
 */
async function confirmOrThrow(
  confirm: GenerateOptions["confirm"],
  request: MigrateGenerateConfirmation,
): Promise<boolean> {
  if (!confirm) throw confirmationRequiredError([request]);
  return await confirm(request);
}

/**
 * Delete the existing migration directories for `init`, after `confirm` approves.
 * @param {NamespaceWithMigrations[]} namespaces - Namespaces with migrations
 * @param {GenerateOptions} options - Generate options
 * @returns {Promise<string[]>} Namespaces whose migration directory was deleted
 */
async function clearMigrationDirectories(
  namespaces: NamespaceWithMigrations[],
  options: GenerateOptions,
): Promise<string[]> {
  const onProgress = guardProgressListener(options.onProgress);
  const directories = existingMigrationDirectories(namespaces);
  if (directories.length > 0) {
    if (!(await confirmOrThrow(options.confirm, { type: "init", directories }))) {
      throw CLIError({
        code: "MIGRATION_GENERATE_CANCELLED",
        message: "Migration generation cancelled. No migration files were deleted.",
      });
    }
    for (const { namespace, path: directory } of directories) {
      try {
        await fsPromises.rm(directory, { recursive: true, force: true });
      } catch (error) {
        logger.error(`Failed to delete ${directory}: ${error}`);
        throw error;
      }
      onProgress({ type: "migrationDirectoryDeleted", namespace, path: directory });
    }
  }
  const cleared = directories.map(({ namespace }) => namespace);
  onProgress({ type: "migrationDirectoriesCleared", namespaces: cleared });
  return cleared;
}

/** **Beta:** A migration `migrateGenerate()` wrote; paths are null for files it did not write. */
export type GeneratedMigration = {
  namespace: string;
  /**
   * What the migration carries:
   * - `initial`: the baseline of a namespace without migrations, or the one `init` writes.
   * - `diff`: the schema changes since the namespace's last migration.
   * - `dataOnly`: no schema change; the migration exists to run its script.
   * - `expand` and `contract`: the two migrations that convert a field named in `expandContracts`
   *   through a temporary field. The `expand` script converts the values and needs editing; the
   *   `contract` script copies them back and is complete.
   */
  kind: "initial" | "diff" | "dataOnly" | "expand" | "contract";
  migrationNumber: number;
  schemaPath: string | null;
  diffPath: string | null;
  migratePath: string | null;
  dbTypesPath: string | null;
  pgliteSchemaPath: string | null;
  pgliteSchemaError: string | null;
  /**
   * The changes in this migration that can lose data, the same ones its `migrationWritten` or
   * `conversionWritten` event lists; left out when there are none. A field conversion lists them on
   * its `contract` migration.
   */
  dataLossWarnings?: Readonly<WarningChangeInfo>[];
};

/** **Beta:** The outcome of generating TailorDB migrations. */
export type GenerateResult = {
  changed: boolean;
  /** Namespaces whose migration directory `init` deleted */
  clearedNamespaces: string[];
  /** Namespaces whose breaking changes `confirm` declined */
  skippedNamespaces: string[];
  migrations: GeneratedMigration[];
  /** What the generation warned about, in the order it warned; left out when there is nothing */
  warnings?: CLIWarning[];
};

type WrittenMigrationFiles = {
  migrationNumber: number;
  diffFilePath: string;
  migrateFilePath?: string | undefined;
  dbTypesFilePath?: string | undefined;
  pgliteSchemaFilePath?: string | undefined;
  pgliteSchemaError?: string | undefined;
};

function generatedMigration(
  namespace: string,
  kind: GeneratedMigration["kind"],
  files: WrittenMigrationFiles,
  dataLossWarnings: WarningChangeInfo[] = [],
): GeneratedMigration {
  return {
    namespace,
    kind,
    migrationNumber: files.migrationNumber,
    schemaPath: null,
    diffPath: files.diffFilePath,
    migratePath: files.migrateFilePath ?? null,
    dbTypesPath: files.dbTypesFilePath ?? null,
    pgliteSchemaPath: files.pgliteSchemaFilePath ?? null,
    pgliteSchemaError: files.pgliteSchemaError ?? null,
    ...(dataLossWarnings.length > 0 ? { dataLossWarnings } : {}),
  };
}

/**
 * Name the options that recreate a namespace's baseline.
 * @param {InitHintTarget} target - Namespace whose baseline to recreate
 * @returns {string} The options to pass
 */
function formatInitOptionHint(target: InitHintTarget): string {
  return `${INIT_OPTION} and ${NAMESPACE_OPTION} set to "${target.namespace}"`;
}

/**
 * Generate migration files for TailorDB schema changes
 *
 * **Beta:** This API may change in future releases.
 * Before `init` deletes migrations, and before a namespace's breaking changes are written, it asks
 * `confirm`; without `confirm`, a call that needs a confirmation rejects with
 * `MIGRATION_GENERATE_CONFIRMATION_REQUIRED` before writing anything.
 * @param {GenerateOptions} options - Generation options
 * @returns {Promise<GenerateResult>} The migrations written, the directories cleared, and the namespaces skipped
 */
export async function generate(options: GenerateOptions): Promise<GenerateResult> {
  return runGenerate(options, {});
}

/**
 * Generate migration files for TailorDB schema changes, collecting the warnings the run reports
 * @param {GenerateOptions} options - Generation options
 * @param {GenerateHooks} hooks - Questions and wording the CLI supplies
 * @returns {Promise<GenerateResult>} The migrations written, the directories cleared, the namespaces skipped, and the warnings
 */
async function runGenerate(
  options: GenerateOptions,
  hooks: GenerateHooks,
): Promise<GenerateResult> {
  return withCollectedWarnings(() => generateMigrations(options, hooks));
}

/**
 * Generate migration files for TailorDB schema changes
 * @param {GenerateOptions} callerOptions - Generation options
 * @param {GenerateHooks} hooks - Questions and wording the CLI supplies
 * @returns {Promise<GenerateResult>} The migrations written, the directories cleared, and the namespaces skipped
 */
async function generateMigrations(
  callerOptions: GenerateOptions,
  hooks: GenerateHooks,
): Promise<GenerateResult> {
  const options: GenerateOptions = {
    ...callerOptions,
    onProgress: guardProgressListener(callerOptions.onProgress),
  };
  const onProgress = guardProgressListener(options.onProgress);
  const specs = parseOptions(specOptionsSchema, {
    renames: options.renames,
    drops: options.drops,
    expandContracts: options.expandContracts,
  });
  // Load configuration
  const loaded = await loadConfigFile(options.configPath);
  const config = configOf(loaded);
  const configDir = path.dirname(config.path);
  const modes = resolveMigrationRuntimeModes(loaded);

  // Get namespaces with migrations config
  const namespacesWithMigrations: NamespaceWithMigrations[] = getNamespacesWithMigrations(
    config,
    configDir,
  );

  if (namespacesWithMigrations.length === 0) {
    onProgress({ type: "noMigrationNamespaces" });
    return { changed: false, clearedNamespaces: [], skippedNamespaces: [], migrations: [] };
  }

  const renameFlags: LabeledSpec<FieldRenameSpec>[] = [];
  const typeRenameFlags: LabeledSpec<TypeRenameSpec>[] = [];
  const nestedRenameFlags: LabeledSpec<NestedMemberRenameSpec>[] = [];
  for (const spec of specs.renames ?? []) {
    const label = formatRenameSpec(spec);
    if ("previousTableName" in spec) {
      typeRenameFlags.push({ label, spec });
    } else if ("previousPath" in spec) {
      nestedRenameFlags.push({ label, spec });
    } else {
      renameFlags.push({ label, spec });
    }
  }
  const dropFlags: LabeledSpec<FieldDropSpec>[] = [];
  const typeDropFlags: LabeledSpec<TypeDropSpec>[] = [];
  const nestedDropFlags: LabeledSpec<NestedMemberDropSpec>[] = [];
  for (const spec of specs.drops ?? []) {
    const label = formatDropSpec(spec);
    if ("path" in spec) {
      nestedDropFlags.push({ label, spec });
    } else if ("fieldName" in spec) {
      dropFlags.push({ label, spec });
    } else {
      typeDropFlags.push({ label, spec });
    }
  }
  const expandContractFlags: LabeledSpec<FieldExpandContractSpec>[] = (
    specs.expandContracts ?? []
  ).map((spec) => ({ label: fieldKey(spec.tableName, spec.fieldName), spec }));
  // --init regenerates the baseline from scratch, so there is no previous
  // schema a rename, drop, or field conversion could apply to
  const hasRenameOrDropFlags =
    renameFlags.length > 0 ||
    typeRenameFlags.length > 0 ||
    nestedRenameFlags.length > 0 ||
    dropFlags.length > 0 ||
    typeDropFlags.length > 0 ||
    nestedDropFlags.length > 0;
  if (options.init && (hasRenameOrDropFlags || expandContractFlags.length > 0)) {
    throw CLIError({
      code: "MIGRATION_GENERATE_OPTIONS_CONFLICT",
      message: `${RENAMES_OPTION}, ${DROPS_OPTION}, and ${EXPAND_CONTRACTS_OPTION} cannot be used together with ${INIT_OPTION}.`,
      command: "tailordb migration generate",
    });
  }
  assertNoRenameDropConflict(
    renameFlags.map(({ spec }) => fieldKey(spec.tableName, spec.previousFieldName)),
    dropFlags.map(({ spec }) => fieldKey(spec.tableName, spec.fieldName)),
  );
  assertNoRenameDropConflict(
    nestedRenameFlags.map(({ spec }) => nestedMemberKey({ ...spec, path: spec.previousPath })),
    nestedDropFlags.map(({ spec }) => nestedMemberKey(spec)),
  );
  assertNoRenameDropConflict(
    typeRenameFlags.map(({ spec }) => spec.previousTableName),
    typeDropFlags.map(({ spec }) => spec.tableName),
  );
  if (options.namespace !== undefined && !options.dataOnly && !options.init) {
    throw CLIError({
      code: "MIGRATION_GENERATE_OPTIONS_CONFLICT",
      message: `${NAMESPACE_OPTION} can only be used together with ${DATA_ONLY_OPTION} or ${INIT_OPTION}.`,
      command: "tailordb migration generate",
    });
  }
  // A data-only migration must not carry schema changes, so every flag that
  // shapes a schema diff is meaningless with it
  if (
    options.dataOnly &&
    (options.init || hasRenameOrDropFlags || expandContractFlags.length > 0)
  ) {
    throw CLIError({
      code: "MIGRATION_GENERATE_OPTIONS_CONFLICT",
      message: `${INIT_OPTION}, ${RENAMES_OPTION}, ${DROPS_OPTION}, and ${EXPAND_CONTRACTS_OPTION} cannot be used together with ${DATA_ONLY_OPTION}.`,
      command: "tailordb migration generate",
    });
  }

  if (options.dataOnly && !options.namespace && namespacesWithMigrations.length > 1) {
    const namespaces = namespacesWithMigrations.map(({ namespace }) => namespace);
    throw CLIError({
      code: "MIGRATION_NAMESPACE_REQUIRED",
      message: `Multiple TailorDB namespaces have migrations configured: ${namespaces.join(", ")}`,
      suggestion: `Choose the namespace with ${NAMESPACE_OPTION}.`,
      command: "tailordb migration generate",
      context: { namespaces },
    });
  }
  const targetNamespace =
    options.dataOnly || options.namespace !== undefined
      ? resolveTargetNamespace(namespacesWithMigrations, options.namespace)
      : undefined;
  const namespacesToLoad =
    targetNamespace === undefined
      ? namespacesWithMigrations
      : namespacesWithMigrations.filter(({ namespace }) => namespace === targetNamespace);
  const initTarget = options.init ? namespacesToLoad[0] : undefined;
  if (initTarget && targetNamespace !== undefined) {
    assertNoNestedNamespaceMigrations(initTarget, namespacesWithMigrations);
  }

  // Load application and all tables
  const { services: application } = await defineConfigFileServices(loaded);

  // Schema generation loads every namespace before writing so --rename flags
  // can be validated globally; --data-only and --init --namespace load only their target.
  const generations: NamespaceGeneration[] = [];
  for (const { namespace, migrationsDir } of namespacesToLoad) {
    onProgress({ type: "namespaceStarted", namespace });

    // Validate existing migration files before generating new ones; --init
    // discards them, so a broken history must not block it
    if (!options.init) {
      assertValidMigrationFiles(
        migrationsDir,
        namespace,
        config.path,
        hooks.formatInitHint ?? formatInitOptionHint,
      );
    }

    // Find the TailorDB service for this namespace
    const tailordbService = application.tailorDBServices.find((s) => s.namespace === namespace);
    if (!tailordbService) {
      onProgress({ type: "serviceNotFound", namespace });
      continue;
    }

    // Load tables for this service
    await loadTailorDBTypes([tailordbService], { checkTypeNamesOf: undefined });

    const localTypesObj = tailordbService.types;

    generations.push({
      namespace,
      migrationsDir,
      // Create snapshot from current local tables
      currentSnapshot: createSnapshotFromLocalTypes(localTypesObj, namespace),
      // Returns null when the migrations directory is missing or empty;
      // throws when existing migration files are invalid.
      previousSnapshot: options.init ? null : reconstructSnapshotFromMigrations(migrationsDir),
    });
  }

  if (options.dataOnly && targetNamespace !== undefined) {
    const migration = await generateDataOnlyMigration(generations, targetNamespace, options, modes);
    return {
      changed: true,
      clearedNamespaces: [],
      skippedNamespaces: [],
      migrations: [migration],
    };
  }

  // A flag applies to a namespace only when that namespace actually removed
  // the old field or table (and, for renames, added the new one); another
  // namespace may define a table with the same name
  const renameSpecsByNamespace = matchFlagsToNamespaces(
    renameFlags,
    generations,
    renameSpecApplies,
    `${RENAMES_OPTION} does not match a removed + added field pair`,
  );
  const typeRenameSpecsByNamespace = matchFlagsToNamespaces(
    typeRenameFlags,
    generations,
    typeRenameSpecApplies,
    `${RENAMES_OPTION} does not match a removed + added table pair`,
  );
  const dropSpecsByNamespace = matchFlagsToNamespaces(
    dropFlags,
    generations,
    dropSpecApplies,
    `${DROPS_OPTION} does not match a removed field`,
  );
  const typeDropSpecsByNamespace = matchFlagsToNamespaces(
    typeDropFlags,
    generations,
    typeDropSpecApplies,
    `${DROPS_OPTION} does not match a removed table`,
  );
  const nestedRenameSpecsByNamespace = matchFlagsToNamespaces(
    nestedRenameFlags,
    generations,
    nestedMemberRenameSpecApplies,
    `${RENAMES_OPTION} does not match a removed + added nested member pair`,
  );
  const nestedDropSpecsByNamespace = matchFlagsToNamespaces(
    nestedDropFlags,
    generations,
    nestedMemberDropSpecApplies,
    `${DROPS_OPTION} does not match a removed nested member`,
  );

  const expandContractKeysByNamespace = new Map<string, Set<string>>();
  const matchedExpandContractFlags = new Set<LabeledSpec<FieldExpandContractSpec>>();
  const ineligibleExpandContracts: string[] = [];
  for (const { namespace, previousSnapshot, currentSnapshot } of generations) {
    if (!previousSnapshot) continue;
    const applicable: LabeledSpec<FieldExpandContractSpec>[] = [];
    for (const flag of expandContractFlags) {
      const { spec } = flag;
      const before = previousSnapshot.tables[spec.tableName]?.fields[spec.fieldName];
      const after = currentSnapshot.tables[spec.tableName]?.fields[spec.fieldName];
      if (!before || !after || !hasFieldShapeChange(before, after)) continue;
      matchedExpandContractFlags.add(flag);
      const eligibility = getExpandContractEligibility({
        previous: previousSnapshot,
        current: currentSnapshot,
        tableName: spec.tableName,
        fieldName: spec.fieldName,
      });
      if (!eligibility.eligible) {
        ineligibleExpandContracts.push(
          `${EXPAND_CONTRACTS_OPTION} cannot convert ${flag.label} (namespace: ${namespace}): ${eligibility.reason}`,
        );
        continue;
      }
      applicable.push(flag);
    }
    expandContractKeysByNamespace.set(
      namespace,
      new Set(applicable.map(({ spec }) => fieldKey(spec.tableName, spec.fieldName))),
    );
  }
  const unusedExpandContracts = expandContractFlags.filter(
    (flag) => !matchedExpandContractFlags.has(flag),
  );
  if (unusedExpandContracts.length > 0) {
    throw CLIError({
      code: "MIGRATION_EXPAND_CONTRACT_UNMATCHED",
      message: `${EXPAND_CONTRACTS_OPTION} does not match a field whose type or array-ness changed: ${unusedExpandContracts
        .map((flag) => flag.label)
        .join(", ")}`,
      command: "tailordb migration generate",
    });
  }
  if (ineligibleExpandContracts.length > 0) {
    throw CLIError({
      code: "MIGRATION_EXPAND_CONTRACT_INELIGIBLE",
      message: ineligibleExpandContracts.join("\n"),
    });
  }

  // Resolve renames for every namespace before any migration file is written,
  // so all candidates are reported in one run and an abort (a decline, an
  // unresolved candidate, or an invalid spec in a later namespace) leaves no
  // namespace partially generated. compareSnapshots validates the specs.
  const unresolvedCandidates: UnresolvedRenameCandidate[] = [];
  for (const generation of generations) {
    const { namespace, previousSnapshot, currentSnapshot } = generation;
    if (!previousSnapshot) continue;
    const diff = compareSnapshots(previousSnapshot, currentSnapshot);
    if (!hasChanges(diff)) {
      generation.diff = diff;
      continue;
    }
    const resolution = await resolveRenames(previousSnapshot, currentSnapshot, diff, hooks, {
      fieldRenames: renameSpecsByNamespace.get(namespace) ?? [],
      typeRenames: typeRenameSpecsByNamespace.get(namespace) ?? [],
      fieldDrops: dropSpecsByNamespace.get(namespace) ?? [],
      typeDrops: typeDropSpecsByNamespace.get(namespace) ?? [],
      nestedMemberRenames: nestedRenameSpecsByNamespace.get(namespace) ?? [],
      nestedMemberDrops: nestedDropSpecsByNamespace.get(namespace) ?? [],
    });
    generation.diff = resolution.diff;
    unresolvedCandidates.push(...resolution.unresolved);
    generation.expandPlans = await resolveExpandContractPlans({
      previousSnapshot,
      currentSnapshot,
      diff: resolution.diff,
      offerConversion: hooks.offerConversion,
      confirmedKeys: expandContractKeysByNamespace.get(namespace) ?? new Set(),
    });
  }

  // Failing beats warning here: a candidate left unresolved in a
  // non-interactive run would be written as remove + add and silently drop
  // the field's or table's data at deploy
  if (unresolvedCandidates.length > 0) {
    const details = unresolvedCandidates
      .map(
        ({ namespace, label, targets }) =>
          `  - ${label} → ${targets.join(", ")}? (namespace: ${namespace})`,
      )
      .join("\n");
    throw CLIError({
      code: "MIGRATION_RENAME_UNRESOLVED",
      message: `Possible rename(s) detected:\n${details}`,
      suggestion: hooks.renameHint ?? RENAME_SPEC_HINT,
      command: "tailordb migration generate",
      context: { candidates: unresolvedCandidates.map((candidate) => ({ ...candidate })) },
    });
  }

  assertMigrationNumbersAvailable(
    generations.filter(
      ({ previousSnapshot, diff }) => previousSnapshot && diff && hasChanges(diff),
    ),
    options.configPath,
  );

  if (!options.confirm) {
    const confirmations = breakingChangeConfirmations(generations);
    if (confirmations.length > 0) throw confirmationRequiredError(confirmations);
  }

  // --init deletes only after every step above, so their failures keep the migrations intact
  const clearedNamespaces = options.init
    ? await clearMigrationDirectories(namespacesToLoad, options)
    : [];

  const skippedNamespaces: string[] = [];
  const migrations: GeneratedMigration[] = [];
  for (const {
    namespace,
    migrationsDir,
    currentSnapshot,
    previousSnapshot,
    diff,
    expandPlans,
  } of generations) {
    if (!previousSnapshot) {
      // First migration - generate initial schema snapshot
      const migration = await generateInitialSnapshot(namespace, currentSnapshot, migrationsDir);
      onProgress({
        type: "baselineWritten",
        migration,
        tableCount: Object.keys(currentSnapshot.tables).length,
      });
      migrations.push(migration);
    } else {
      const generated = await generateDiffFromSnapshot(
        {
          namespace,
          migrationsDir,
          previousSnapshot,
          currentSnapshot,
          diff: assertDefined(diff, "Migration diff was not resolved during preflight"),
          expandPlans: expandPlans ?? [],
        },
        { options, hooks, modes },
      );
      if (generated.declined) skippedNamespaces.push(namespace);
      migrations.push(...generated.migrations);
    }
  }
  return {
    changed: clearedNamespaces.length > 0 || migrations.length > 0,
    clearedNamespaces,
    skippedNamespaces,
    migrations,
  };
}

/**
 * Generate a data-only migration: a numbered entry with an empty diff that
 * exists to run a migration script against the unchanged schema.
 * @param {readonly NamespaceGeneration[]} generations - Snapshots per namespace
 * @param {string} namespace - Target namespace
 * @param {GenerateOptions} options - Generate options
 * @param modes - Runtime modes of the script; recorded in `diff.json`
 * @returns {Promise<GeneratedMigration>} The migration written
 */
async function generateDataOnlyMigration(
  generations: readonly NamespaceGeneration[],
  namespace: string,
  options: GenerateOptions,
  modes: MigrationRuntimeModes,
): Promise<GeneratedMigration> {
  const onProgress = guardProgressListener(options.onProgress);
  const generation = generations.find((g) => g.namespace === namespace);
  if (!generation) {
    throw CLIError({
      code: "TAILORDB_NAMESPACE_NOT_FOUND",
      message: `No TailorDB service found for namespace "${namespace}"`,
    });
  }
  const { migrationsDir, previousSnapshot, currentSnapshot } = generation;
  if (!previousSnapshot) {
    throw CLIError({
      code: "MIGRATION_BASELINE_NOT_FOUND",
      message: `Namespace "${namespace}" has no migration baseline.`,
      suggestion: "Create the initial schema snapshot first.",
    });
  }

  const diff = compareSnapshots(previousSnapshot, currentSnapshot);
  if (hasChanges(diff)) {
    onProgress({ type: "schemaChangesPending", namespace, diff });
    throw CLIError({
      code: "MIGRATION_SCHEMA_CHANGES_PENDING",
      message: `Namespace "${namespace}" has schema changes that are not in migration files.`,
      suggestion: `Generate the schema migration first, without ${DATA_ONLY_OPTION}.`,
    });
  }

  assertMigrationNumbersAvailable([generation], options.configPath);
  const migrationNumber = getNextMigrationNumber(migrationsDir);
  const result = await generateDataOnlyMigrationFiles({
    diff: { ...diff, requiresMigrationScript: true },
    migrationsDir,
    migrationNumber,
    snapshot: previousSnapshot,
    description: options.name,
    modes,
  });

  const migration = generatedMigration(namespace, "dataOnly", result);
  onProgress({ type: "migrationWritten", migration, warnings: [] });
  return migration;
}

/** Inputs for {@link resolveExpandContractPlans}. */
interface ResolveExpandContractOptions {
  previousSnapshot: NormalizedSchemaSnapshot;
  currentSnapshot: NormalizedSchemaSnapshot;
  diff: MigrationDiff;
  offerConversion: GenerateHooks["offerConversion"];
  confirmedKeys: ReadonlySet<string>;
}

/**
 * Decide which unsupported field type changes to carry through a migration
 * pair, offering each one that was not already named by a flag.
 * @param input - Snapshots, diff, the offer hook, and flag-approved fields
 * @returns Approved plans, empty when nothing was confirmed
 */
async function resolveExpandContractPlans(
  input: ResolveExpandContractOptions,
): Promise<ExpandContractPlan[]> {
  const { previousSnapshot, currentSnapshot, diff, offerConversion, confirmedKeys } = input;
  const confirmed = new Set(confirmedKeys);

  if (offerConversion) {
    for (const change of diff.changes) {
      if (!isExpandContractCandidate(change)) continue;
      const key = fieldKey(change.tableName, change.fieldName);
      if (confirmed.has(key)) continue;
      if (
        !canConvertField({
          previous: previousSnapshot,
          current: currentSnapshot,
          tableName: change.tableName,
          fieldName: change.fieldName,
        })
      ) {
        continue;
      }

      const { tableName, fieldName, before, after } = change;
      if (await offerConversion({ tableName, fieldName, before, after })) confirmed.add(key);
    }
  }

  return planExpandContract({
    previous: previousSnapshot,
    current: currentSnapshot,
    diff,
    confirmed,
  }).plans;
}

/**
 * Generate the initial schema snapshot
 * @param {string} namespace - Namespace the snapshot belongs to
 * @param {SchemaSnapshot} snapshot - Schema snapshot to save
 * @param {string} migrationsDir - Migrations directory path
 * @returns {Promise<GeneratedMigration>} The baseline migration written
 */
async function generateInitialSnapshot(
  namespace: string,
  snapshot: SchemaSnapshot,
  migrationsDir: string,
): Promise<GeneratedMigration> {
  const result = await generateSchemaFile(snapshot, migrationsDir, INITIAL_SCHEMA_NUMBER);
  return {
    namespace,
    kind: "initial",
    migrationNumber: result.migrationNumber,
    schemaPath: result.filePath,
    diffPath: null,
    migratePath: null,
    dbTypesPath: null,
    pgliteSchemaPath: null,
    pgliteSchemaError: null,
  };
}

/** A `renames`, `drops`, or `expandContracts` entry with its label in the notation of the CLI's flags. */
interface LabeledSpec<S> {
  label: string;
  spec: S;
}

/**
 * Number of dots in the target part of a `--rename` / `--drop` value: 0 for a
 * table, 1 for a field, 2 or more for a member inside a nested field.
 * @param {string} raw - Raw option value
 * @returns {number} Dot count before any ":"
 */
function targetDepth(raw: string): number {
  return (raw.split(":")[0] ?? "").split(".").length - 1;
}

/**
 * Parse `--rename` values into the renames `migrateGenerate()` takes.
 * @param {readonly string[] | undefined} values - Raw option values
 * @returns {RenameSpec[] | undefined} Parsed renames
 */
function parseRenameFlags(values: readonly string[] | undefined): RenameSpec[] | undefined {
  return values?.map((raw) => {
    const depth = targetDepth(raw);
    if (depth >= 2) return parseNestedMemberRenameOption(raw);
    return depth === 1 ? parseRenameOption(raw) : parseTypeRenameOption(raw);
  });
}

/**
 * Parse `--drop` values into the removals `migrateGenerate()` takes.
 * @param {readonly string[] | undefined} values - Raw option values
 * @returns {DropSpec[] | undefined} Parsed removals
 */
function parseDropFlags(values: readonly string[] | undefined): DropSpec[] | undefined {
  return values?.map((raw) => {
    const depth = targetDepth(raw);
    if (depth >= 2) return parseNestedMemberDropOption(raw);
    return depth === 1 ? parseDropOption(raw) : parseTypeDropOption(raw);
  });
}

/** Location of a member inside a nested field. */
interface NestedMemberLocation {
  tableName: string;
  /** Top-level nested field containing the member. */
  fieldName: string;
  /** Member path relative to the top-level field. */
  path: readonly string[];
}

/**
 * Dotted key of a member inside a nested field, e.g. `User.address.zip`.
 * @param {NestedMemberLocation} member - Member location
 * @returns {string} Dotted key
 */
function nestedMemberKey(member: NestedMemberLocation): string {
  return `${member.tableName}.${member.fieldName}.${member.path.join(".")}`;
}

/**
 * Fail when a `--rename` and a `--drop` flag name the same field, table, or nested member.
 * @param {readonly string[]} renamedKeys - Dotted keys of the items `--rename` flags rename
 * @param {readonly string[]} droppedKeys - Dotted keys of the items `--drop` flags drop
 */
function assertNoRenameDropConflict(
  renamedKeys: readonly string[],
  droppedKeys: readonly string[],
): void {
  const dropped = new Set(droppedKeys);
  const conflicting = renamedKeys.filter((key) => dropped.has(key));
  if (conflicting.length > 0) {
    throw CLIError({
      code: "MIGRATION_RENAME_DROP_CONFLICT",
      message: `${RENAMES_OPTION} and ${DROPS_OPTION} conflict for: ${conflicting.join(", ")}`,
      command: "tailordb migration generate",
    });
  }
}

/**
 * Match `--rename` / `--drop` flags against every namespace's snapshots.
 * Throws when a flag applies to no namespace, so a typo cannot silently fall
 * back to remove + add.
 * @param {readonly LabeledSpec<S>[]} flags - Specs of one form
 * @param {readonly NamespaceGeneration[]} generations - Snapshots per namespace
 * @param {(spec: S, previous: SchemaSnapshot, current: SchemaSnapshot) => boolean} applies - Whether a spec matches a namespace's snapshot pair
 * @param {string} unmatchedError - Error prefix for flags that match no namespace
 * @returns {Map<string, S[]>} Applicable specs keyed by namespace
 */
function matchFlagsToNamespaces<S>(
  flags: readonly LabeledSpec<S>[],
  generations: readonly NamespaceGeneration[],
  applies: (spec: S, previous: SchemaSnapshot, current: SchemaSnapshot) => boolean,
  unmatchedError: string,
): Map<string, S[]> {
  const specsByNamespace = new Map<string, S[]>();
  const matched = new Set<(typeof flags)[number]>();
  for (const { namespace, previousSnapshot, currentSnapshot } of generations) {
    if (!previousSnapshot) continue;
    const applicable = flags.filter(({ spec }) => applies(spec, previousSnapshot, currentSnapshot));
    for (const flag of applicable) {
      matched.add(flag);
    }
    specsByNamespace.set(
      namespace,
      applicable.map((flag) => flag.spec),
    );
  }
  const unused = flags.filter((flag) => !matched.has(flag));
  if (unused.length > 0) {
    throw CLIError({
      code: "MIGRATION_FLAG_UNMATCHED",
      message: `${unmatchedError}: ${unused.map((flag) => flag.label).join(", ")}`,
      command: "tailordb migration generate",
    });
  }
  return specsByNamespace;
}

/**
 * Fail before any migration file is written when a namespace has too few
 * migration numbers left within {@link MAX_MIGRATION_NUMBER}.
 * @param {readonly NamespaceGeneration[]} generations - Namespaces about to receive migrations
 * @param {string | undefined} configPath - Config path the current run used, for the re-baseline command
 */
function assertMigrationNumbersAvailable(
  generations: readonly NamespaceGeneration[],
  configPath: string | undefined,
): void {
  const last = formatMigrationNumber(MAX_MIGRATION_NUMBER);
  const exhausted = generations.flatMap(({ namespace, migrationsDir, expandPlans }) => {
    const convertsFieldType = (expandPlans?.length ?? 0) > 0;
    const lastNeeded = getNextMigrationNumber(migrationsDir) + (convertsFieldType ? 1 : 0);
    if (lastNeeded <= MAX_MIGRATION_NUMBER) return [];
    return [
      {
        namespace,
        reason: convertsFieldType
          ? `Namespace "${namespace}" needs two migration numbers to convert a field type, and ${last} is the last one available.`
          : `Namespace "${namespace}" has reached migration ${last}, the last number available.`,
      },
    ];
  });
  if (exhausted.length === 0) return;
  const rebaselineCommands = exhausted
    .map(({ namespace }) => formatRebaselineHint({ namespace, configPath }))
    .join(" and ");
  throw CLIError({
    code: "MIGRATION_NUMBER_EXHAUSTED",
    message: exhausted.map(({ reason }) => reason).join("\n"),
    suggestion: `Re-baseline the migration history with ${rebaselineCommands}, then generate again. Re-baselining requires the history to reproduce the local schema, so set aside schema changes not yet in a migration until it finishes.`,
    context: { namespaces: exhausted.map(({ namespace }) => namespace) },
  });
}

/** Snapshots collected for one namespace before any migration file is written. */
interface NamespaceGeneration {
  namespace: string;
  migrationsDir: string;
  currentSnapshot: NormalizedSchemaSnapshot;
  previousSnapshot: NormalizedSchemaSnapshot | null;
  /** Diff with confirmed renames, set during preflight when a previous snapshot exists. */
  diff?: MigrationDiff | undefined;
  /** Field type changes confirmed for a migration pair during preflight. */
  expandPlans?: ExpandContractPlan[] | undefined;
}

/** A rename candidate that a non-interactive run could not resolve. */
interface UnresolvedRenameCandidate {
  namespace: string;
  /** Removed field, table, or nested member (`Table.field.member`) with rename candidates. */
  label: string;
  targets: string[];
}

/** The outcome of resolving one namespace's rename candidates. */
interface RenameResolution {
  diff: MigrationDiff;
  unresolved: UnresolvedRenameCandidate[];
}

/** One namespace's `--rename` / `--drop` specs. */
interface NamespaceRenameSpecs {
  fieldRenames: readonly FieldRenameSpec[];
  typeRenames: readonly TypeRenameSpec[];
  fieldDrops: readonly FieldDropSpec[];
  typeDrops: readonly TypeDropSpec[];
  nestedMemberRenames: readonly NestedMemberRenameSpec[];
  nestedMemberDrops: readonly NestedMemberDropSpec[];
}

/** A removed field, table, or nested member with the added siblings it could have been renamed to. */
interface RenameQuestion {
  label: string;
  /** Not derived from `label`: names can contain dots, so splitting `label` cannot recover it. */
  oldName: string;
  added: string[];
  keyOf: (name: string) => string;
  claimed: Set<string>;
  dropped: ReadonlySet<string>;
  kind: "field" | "member";
  record: (newName: string) => void;
}

/**
 * The table rename candidate to ask about next: one that points at no other
 * candidate, so that declining a table does not leave a confirmed rename of a
 * table that pointed at it. Candidates that point at each other are asked in
 * diff order.
 * @param {TypeRenameCandidate[]} candidates - Table rename candidates still undecided
 * @returns {TypeRenameCandidate | undefined} The candidate to ask about, if any remain
 */
function firstToAsk(candidates: TypeRenameCandidate[]): TypeRenameCandidate | undefined {
  const undecided = new Set(candidates.map(({ removed }) => removed.tableName));
  return (
    candidates.find(({ removed }) =>
      collectForeignKeyTargets(removed.before.fields).every(
        (target) => target === removed.tableName || !undecided.has(target),
      ),
    ) ?? candidates[0]
  );
}

/**
 * Remove the renames the user confirmed that a table removal decided since no longer
 * allows, such as one table of two that point at each other when the other is removed.
 * A removed rename leaves its tables as a removal and an addition.
 * @param {MigrationDiff} diff - Diff computed without rename knowledge
 * @param {TypeRenameSpec[]} typeRenames - Table renames decided so far; renames that no longer hold are removed
 * @param {TypeDropSpec[]} typeDrops - Table removals decided so far
 * @param {TypeRenameSpec[]} confirmedByAnswer - The renames among `typeRenames` that an answer confirmed; same removal applies
 */
function takeBackRenamesThatNoLongerHold(
  diff: MigrationDiff,
  typeRenames: TypeRenameSpec[],
  typeDrops: TypeDropSpec[],
  confirmedByAnswer: TypeRenameSpec[],
): void {
  const noLongerHolds = (rename: TypeRenameSpec): boolean => {
    const others = typeRenames.filter((other) => other !== rename);
    return !findTypeRenameCandidates(diff, { typeRenames: others, typeDrops }).some(
      (candidate) =>
        candidate.removed.tableName === rename.previousTableName &&
        candidate.added.some((added) => added.tableName === rename.tableName),
    );
  };
  for (
    let lost = confirmedByAnswer.find(noLongerHolds);
    lost;
    lost = confirmedByAnswer.find(noLongerHolds)
  ) {
    typeRenames.splice(typeRenames.indexOf(lost), 1);
    confirmedByAnswer.splice(confirmedByAnswer.indexOf(lost), 1);
    logger.info(
      `${lost.previousTableName} → ${lost.tableName} is no longer treated as a rename: a table it depends on was not renamed.`,
    );
  }
}

/**
 * Resolve field, table, and nested member renames for a diff: apply
 * `renames`, skip candidates whose removal `drops` confirms, ask `chooseRename`
 * about the rest, and recompute the diff with the confirmed renames. Without
 * `chooseRename`, the remaining candidates are returned as unresolved for the
 * caller to fail on.
 * @param {NormalizedSchemaSnapshot} previousSnapshot - Previous normalized schema snapshot
 * @param {NormalizedSchemaSnapshot} currentSnapshot - Current normalized schema snapshot
 * @param {MigrationDiff} diff - Diff computed without rename knowledge
 * @param {GenerateHooks} hooks - Questions the CLI supplies
 * @param {NamespaceRenameSpecs} specs - This namespace's `renames` / `drops` specs
 * @returns {Promise<RenameResolution>} Diff with confirmed renames and any unresolved candidates
 */
async function resolveRenames(
  previousSnapshot: NormalizedSchemaSnapshot,
  currentSnapshot: NormalizedSchemaSnapshot,
  diff: MigrationDiff,
  hooks: GenerateHooks,
  specs: NamespaceRenameSpecs,
): Promise<RenameResolution> {
  const { chooseRename } = hooks;
  const fieldRenames = [...specs.fieldRenames];
  const typeRenames = [...specs.typeRenames];
  const nestedMemberRenames = [...specs.nestedMemberRenames];
  const typeDrops = [...specs.typeDrops];
  const settledTables = { typeRenames, typeDrops };
  const unresolved: UnresolvedRenameCandidate[] = [];
  let tableCandidates = findTypeRenameCandidates(diff, settledTables);
  const confirmedByAnswer: TypeRenameSpec[] = [];
  if (chooseRename) {
    for (let next = firstToAsk(tableCandidates); next; next = firstToAsk(tableCandidates)) {
      const { removed, added } = next;
      const oldName = removed.tableName;
      const newName = await chooseRename({
        label: oldName,
        oldName,
        kind: "table",
        targets: added.map((change) => change.tableName),
      });
      if (newName) {
        const confirmed = { previousTableName: oldName, tableName: newName };
        typeRenames.push(confirmed);
        confirmedByAnswer.push(confirmed);
      } else {
        typeDrops.push({ tableName: oldName });
        takeBackRenamesThatNoLongerHold(diff, typeRenames, typeDrops, confirmedByAnswer);
      }
      tableCandidates = findTypeRenameCandidates(diff, settledTables);
    }
  } else {
    for (const { removed, added } of tableCandidates) {
      unresolved.push({
        namespace: diff.namespace,
        label: removed.tableName,
        targets: added.map((change) => change.tableName),
      });
    }
  }
  const claimedFields = new Set(
    fieldRenames.flatMap((spec) => [
      fieldKey(spec.tableName, spec.previousFieldName),
      fieldKey(spec.tableName, spec.fieldName),
    ]),
  );
  const droppedFields = new Set(
    specs.fieldDrops.map((spec) => fieldKey(spec.tableName, spec.fieldName)),
  );
  const claimedMembers = new Set(
    nestedMemberRenames.flatMap((spec) => [
      nestedMemberKey({ ...spec, path: spec.previousPath }),
      nestedMemberKey(spec),
    ]),
  );
  const droppedMembers = new Set(specs.nestedMemberDrops.map((spec) => nestedMemberKey(spec)));

  const questions: RenameQuestion[] = [
    ...findRenameCandidates(diff, settledTables).map((candidate): RenameQuestion => {
      const { tableName, removed, added } = candidate;
      return {
        label: fieldKey(tableName, removed.fieldName),
        oldName: removed.fieldName,
        added: added.map((change) => change.fieldName),
        keyOf: (name) => fieldKey(tableName, name),
        claimed: claimedFields,
        dropped: droppedFields,
        kind: "field",
        record: (fieldName) => {
          fieldRenames.push({ tableName, previousFieldName: removed.fieldName, fieldName });
        },
      };
    }),
    ...findNestedMemberRenameCandidates(diff).map((candidate): RenameQuestion => {
      const { tableName, fieldName, previousPath } = candidate;
      const parent = previousPath.slice(0, -1);
      return {
        label: nestedMemberKey({ tableName, fieldName, path: previousPath }),
        oldName: previousPath[previousPath.length - 1] ?? "",
        added: candidate.added,
        keyOf: (name) => nestedMemberKey({ tableName, fieldName, path: [...parent, name] }),
        claimed: claimedMembers,
        dropped: droppedMembers,
        kind: "member",
        record: (name) => {
          nestedMemberRenames.push({ tableName, fieldName, previousPath, path: [...parent, name] });
        },
      };
    }),
  ];

  const availableTargets = (question: RenameQuestion): string[] =>
    question.added.filter((name) => !question.claimed.has(question.keyOf(name)));
  const pending = questions.filter(
    (question) =>
      !question.dropped.has(question.label) &&
      !question.claimed.has(question.label) &&
      availableTargets(question).length > 0,
  );

  if (!chooseRename) {
    for (const question of pending) {
      unresolved.push({
        namespace: diff.namespace,
        label: question.label,
        targets: availableTargets(question),
      });
    }
  } else {
    for (const question of pending) {
      const addedNames = availableTargets(question);
      if (addedNames.length === 0) continue;
      const { label, oldName, kind } = question;
      const newName = await chooseRename({ label, oldName, kind, targets: addedNames });
      if (newName) {
        question.record(newName);
        question.claimed.add(question.label);
        question.claimed.add(question.keyOf(newName));
      }
    }
  }

  if (
    unresolved.length > 0 ||
    (fieldRenames.length === 0 && typeRenames.length === 0 && nestedMemberRenames.length === 0)
  ) {
    return { diff, unresolved };
  }
  return {
    diff: compareSnapshots(previousSnapshot, currentSnapshot, {
      fieldRenames,
      typeRenames,
      nestedMemberRenames,
    }),
    unresolved,
  };
}

type DiffGeneration = {
  declined: boolean;
  migrations: GeneratedMigration[];
};

/** A namespace with a migration history, its diff resolved during preflight. */
interface ResolvedNamespaceGeneration {
  namespace: string;
  migrationsDir: string;
  previousSnapshot: NormalizedSchemaSnapshot;
  currentSnapshot: NormalizedSchemaSnapshot;
  /** Diff with confirmed renames recorded. */
  diff: MigrationDiff;
  /** Field changes confirmed for a migration pair. */
  expandPlans: readonly ExpandContractPlan[];
}

/** What every namespace's generation shares. */
interface GenerationContext {
  options: GenerateOptions;
  hooks: GenerateHooks;
  modes: MigrationRuntimeModes;
}

/**
 * The unsupported changes of a diff that no confirmed field conversion carries.
 * @param {MigrationDiff} diff - Diff with confirmed renames recorded
 * @param {readonly ExpandContractPlan[]} expandPlans - Field changes confirmed for a migration pair
 * @returns {BreakingChangeInfo[]} Changes no migration can apply
 */
function unsupportedChangesOf(
  diff: MigrationDiff,
  expandPlans: readonly ExpandContractPlan[],
): BreakingChangeInfo[] {
  const plannedKeys = new Set(expandPlans.map((plan) => fieldKey(plan.tableName, plan.fieldName)));
  return diff.breakingChanges.filter(
    (change) =>
      change.unsupported &&
      !(change.fieldName && plannedKeys.has(fieldKey(change.tableName, change.fieldName))),
  );
}

/**
 * The breaking-change confirmations the generation loop would ask, in its order.
 * @param {readonly NamespaceGeneration[]} generations - Namespaces resolved during preflight
 * @returns {MigrateGenerateConfirmation[]} The confirmations needed before the first write
 */
function breakingChangeConfirmations(
  generations: readonly NamespaceGeneration[],
): MigrateGenerateConfirmation[] {
  const confirmations: MigrateGenerateConfirmation[] = [];
  for (const { namespace, previousSnapshot, diff, expandPlans } of generations) {
    if (!previousSnapshot || !diff || !hasChanges(diff)) continue;
    // The loop rejects an unsupported change before it reaches any later namespace
    if (unsupportedChangesOf(diff, expandPlans ?? []).length > 0) break;
    if (diff.hasBreakingChanges) {
      confirmations.push({ type: "breakingChanges", namespace, changes: diff.breakingChanges });
    }
  }
  return confirmations;
}

/**
 * The remediation for unsupported changes.
 * @param {readonly BreakingChangeInfo[]} changes - Changes no migration can apply
 * @param {readonly string[]} convertibleFields - `Table.field` keys `expandContracts` can convert
 * @returns {string} Suggestion text
 */
function unsupportedChangeSuggestion(
  changes: readonly BreakingChangeInfo[],
  convertibleFields: readonly string[],
): string {
  const manual = "Make the change in separate migrations through a temporary field.";
  if (convertibleFields.length === 0) return manual;
  const convert = `Convert ${convertibleFields.join(", ")} through a temporary field with ${EXPAND_CONTRACTS_OPTION}.`;
  const convertible = new Set(convertibleFields);
  const allConvertible = changes.every(
    (change) =>
      change.fieldName !== undefined &&
      convertible.has(fieldKey(change.tableName, change.fieldName)),
  );
  return allConvertible
    ? convert
    : `${convert} Make the other changes in separate migrations through a temporary field.`;
}

/**
 * Generate migration files from a diff resolved during preflight
 * @param {ResolvedNamespaceGeneration} generation - The namespace, its snapshots, diff, and confirmed field conversions
 * @param {GenerationContext} context - Options, hooks, and runtime modes every namespace shares
 * @returns {Promise<DiffGeneration>} Whether `confirm` declined, and the migrations written otherwise
 */
async function generateDiffFromSnapshot(
  generation: ResolvedNamespaceGeneration,
  context: GenerationContext,
): Promise<DiffGeneration> {
  const { namespace, migrationsDir, previousSnapshot, currentSnapshot, diff, expandPlans } =
    generation;
  const { options, hooks, modes } = context;
  const onProgress = guardProgressListener(options.onProgress);
  if (!hasChanges(diff)) {
    onProgress({ type: "noSchemaChanges", namespace });
    return { declined: false, migrations: [] };
  }

  onProgress({ type: "schemaChangesDetected", namespace, diff });

  const unsupportedChanges = unsupportedChangesOf(diff, expandPlans);
  if (unsupportedChanges.length > 0) {
    // A field whose type and array-ness both change is reported twice.
    const convertible = new Set<string>();
    for (const { tableName, fieldName } of unsupportedChanges) {
      if (
        fieldName !== undefined &&
        canConvertField({
          previous: previousSnapshot,
          current: currentSnapshot,
          tableName,
          fieldName,
        })
      ) {
        convertible.add(fieldKey(tableName, fieldName));
      }
    }
    const convertibleFields = [...convertible];
    onProgress({
      type: "unsupportedChangesDetected",
      namespace,
      changes: unsupportedChanges,
      convertibleFields,
    });

    const details = unsupportedChanges
      .map((c) => `  - ${c.tableName}.${c.fieldName}: ${c.reason}`)
      .join("\n");
    throw CLIError({
      code: "MIGRATION_UNSUPPORTED_SCHEMA_CHANGE",
      message: `Unsupported schema changes detected:\n${details}`,
      suggestion: unsupportedChangeSuggestion(unsupportedChanges, convertibleFields),
      context: {
        namespace,
        changes: unsupportedChanges.map(({ tableName, fieldName, reason }) => ({
          tableName,
          fieldName,
          reason,
        })),
        convertibleFields,
      },
    });
  }

  if (diff.hasBreakingChanges) {
    const confirmed = await confirmOrThrow(options.confirm, {
      type: "breakingChanges",
      namespace,
      changes: diff.breakingChanges,
    });
    if (!confirmed) {
      onProgress({ type: "namespaceSkipped", namespace });
      return { declined: true, migrations: [] };
    }
  }

  if (expandPlans.length > 0) {
    const pair = await generateExpandContractMigrations({
      previousSnapshot,
      currentSnapshot,
      resolvedDiff: diff,
      plans: expandPlans,
      migrationsDir,
      description: options.name,
      modes,
    });
    const expand = generatedMigration(namespace, "expand", pair.expand);
    const contract = generatedMigration(namespace, "contract", pair.contract, diff.warnings);
    onProgress({
      type: "conversionWritten",
      expand,
      contract,
      fields: expandPlans.map((plan) => fieldKey(plan.tableName, plan.fieldName)),
      warnings: diff.warnings,
    });
    return { declined: false, migrations: [expand, contract] };
  }

  // Get next migration number
  const migrationNumber = getNextMigrationNumber(migrationsDir);

  // Generate diff and optional migration script (pass previousSnapshot for db.ts generation)
  const result = await generateDiffFiles(
    diff,
    migrationsDir,
    migrationNumber,
    previousSnapshot,
    options.name,
    [],
    modes,
  );

  const migration = generatedMigration(namespace, "diff", result, diff.warnings);
  onProgress({ type: "migrationWritten", migration, warnings: diff.warnings });
  if (!result.migrateFilePath && diff.hasWarnings) {
    await hooks.acknowledgeNoScript?.({
      namespace,
      migrationsDir,
      migrationNumber: result.migrationNumber,
    });
  }
  return { declined: false, migrations: [migration] };
}

/** Inputs for {@link generateExpandContractMigrations}. */
interface GenerateExpandContractOptions {
  previousSnapshot: NormalizedSchemaSnapshot;
  currentSnapshot: NormalizedSchemaSnapshot;
  resolvedDiff: MigrationDiff;
  plans: readonly ExpandContractPlan[];
  migrationsDir: string;
  description?: string | undefined;
  modes: MigrationRuntimeModes;
}

/**
 * Write the two migrations that carry a field type change: one that converts
 * values into a temporary field, and one that renames it back.
 * @param input - Snapshots, confirmed plans, and output location
 * @returns The conversion and rename migrations written
 */
async function generateExpandContractMigrations(
  input: GenerateExpandContractOptions,
): Promise<{ expand: WrittenMigrationFiles; contract: WrittenMigrationFiles }> {
  const {
    previousSnapshot,
    currentSnapshot,
    resolvedDiff,
    plans,
    migrationsDir,
    description,
    modes,
  } = input;
  const intermediateSnapshot = buildIntermediateSnapshot(previousSnapshot, plans);
  // Comparing from the relaxed base records the removal with an optional
  // contract, which is what the deploy restores while the script clears it.
  const expandDiff = buildExpandDiff(previousSnapshot, intermediateSnapshot, plans);
  const confirmedFieldRenames: FieldRenameSpec[] = resolvedDiff.changes
    .filter((change) => change.kind === "field_renamed")
    .map(({ tableName, previousFieldName, fieldName }) => ({
      tableName,
      previousFieldName,
      fieldName,
    }));
  const confirmedTypeRenames: TypeRenameSpec[] = resolvedDiff.changes
    .filter((change) => change.kind === "table_renamed")
    .map(({ previousTableName, tableName }) => ({ previousTableName, tableName }));
  const confirmedNestedRenames: NestedMemberRenameSpec[] = resolvedDiff.changes.flatMap((change) =>
    change.kind === "field_modified"
      ? (change.memberRenames ?? []).map((rename) => ({
          tableName: change.tableName,
          fieldName: change.fieldName,
          ...rename,
        }))
      : [],
  );
  const contractDiff = compareSnapshots(intermediateSnapshot, currentSnapshot, {
    nestedMemberRenames: confirmedNestedRenames,
    fieldRenames: [
      ...confirmedFieldRenames,
      ...plans.map((plan) => ({
        tableName: plan.tableName,
        previousFieldName: plan.tempFieldName,
        fieldName: plan.fieldName,
      })),
    ],
    typeRenames: confirmedTypeRenames,
  });

  const expandNumber = getNextMigrationNumber(migrationsDir);
  const expand = await generateDiffFiles(
    expandDiff,
    migrationsDir,
    expandNumber,
    previousSnapshot,
    description,
    plans,
    modes,
  );
  const contract = await generateDiffFiles(
    contractDiff,
    migrationsDir,
    expandNumber + 1,
    intermediateSnapshot,
    description,
    [],
    modes,
    plans,
  );

  return { expand, contract };
}

/** How the command renders a run. */
interface GenerateView {
  /** Whether the command asks the CLI-only questions, which also print the follow-up commands themselves. */
  interactive: boolean;
  /** Config path the current run used, kept in the suggested commands. */
  configPath: string | undefined;
}

/**
 * Show what a confirmation is about, then ask it unless `--yes` answered it.
 * @param {MigrateGenerateConfirmation} request - The confirmation to ask
 * @param {boolean} yes - Whether `--yes` was given
 * @returns {Promise<boolean>} Whether to proceed
 */
async function confirmAtTerminal(
  request: MigrateGenerateConfirmation,
  yes: boolean,
): Promise<boolean> {
  logger.newline();
  if (request.type === "init") {
    logger.warn("This will DELETE all existing migration files:");
    for (const { namespace, path: directory } of request.directories) {
      logger.log(`  - ${namespace}: ${directory}`);
    }
    logger.newline();
  } else {
    logger.warn(formatBreakingChanges(request.changes));
  }
  if (yes) return true;
  const confirmed = await prompt.confirm(
    request.type === "init"
      ? {
          message: "Are you sure you want to delete these directories and start fresh?",
          default: false,
        }
      : { message: "Continue generating migration?", default: true },
  );
  if (confirmed) logger.newline();
  return confirmed;
}

/**
 * Ask the user whether a removed field, table, or nested member was renamed to
 * one of the compatible added siblings.
 * @param {RenameChoice} choice - Removed item and its rename targets
 * @returns {Promise<string | undefined>} Confirmed new name, if any
 */
async function promptRename(choice: RenameChoice): Promise<string | undefined> {
  const { label, oldName, kind, targets } = choice;
  const compatibility = kind === "table" ? "schema" : "type";
  const [firstName] = targets;
  if (targets.length === 1 && firstName) {
    const isRename = await prompt.confirm({
      message: `${label} was removed and ${firstName} was added with a compatible ${compatibility}. Was it renamed to ${firstName}?`,
      default: true,
    });
    return isRename ? firstName : undefined;
  }
  const selected = await prompt.select({
    message: `${label} was removed. Was it renamed to one of these added ${kind}s?`,
    choices: [
      ...targets.map((name) => ({
        name: `Yes, renamed to ${name}`,
        value: name as string | null,
      })),
      { name: `No, ${oldName} was removed`, value: null },
    ],
  });
  return selected ?? undefined;
}

/**
 * Offer to convert a field type change through two migrations.
 * @param {FieldConversionOffer} offer - The changed field
 * @returns {Promise<boolean>} Whether the user approved the conversion
 */
async function promptConversion(offer: FieldConversionOffer): Promise<boolean> {
  const field = `${offer.tableName}.${offer.fieldName}`;
  logger.newline();
  logger.info(
    `${field} changes from ${formatFieldShape(offer.before)} to ${formatFieldShape(offer.after)}, which cannot be applied in one step.`,
  );
  return await prompt.confirm({
    message: `Generate two migrations to convert ${field} through a temporary field?`,
    default: true,
  });
}

/**
 * Print the commands that add a script to a migration, or record that it has none.
 * @param {Pick<GeneratedMigration, "namespace" | "migrationNumber">} migration - The migration written without a script
 * @param {string | undefined} configPath - Config path the current run used
 */
function printScriptCommands(
  migration: Pick<GeneratedMigration, "namespace" | "migrationNumber">,
  configPath: string | undefined,
): void {
  const commandOptions = {
    migrationNumber: migration.migrationNumber,
    namespace: migration.namespace,
    configPath,
  };
  logger.log("To add a custom migrate.ts, run:");
  logger.log(`  ${styles.bold(formatMigrationScriptHint(commandOptions))}`);
  logger.log("To record that this migration intentionally has no script, run:");
  logger.log(`  ${styles.bold(formatMigrationScriptHint({ ...commandOptions, noScript: true }))}`);
}

/**
 * Offer to record a --no-script acknowledgment for a warning-only migration,
 * or print the follow-up commands when the user declines.
 * @param {NoScriptMigration} migration - The migration written without a script
 * @param {string | undefined} configPath - Config path the current run used
 */
async function promptNoScriptAcknowledgment(
  migration: NoScriptMigration,
  configPath: string | undefined,
): Promise<void> {
  const record = await prompt.confirm({
    message: "Record a reason acknowledging that this migration intentionally has no script?",
    default: true,
  });
  if (!record) {
    printScriptCommands(migration, configPath);
    return;
  }
  const reason = await prompt.text({
    message: "Reason:",
    validate: (value) => value.trim() !== "" || "Reason must not be empty.",
  });
  const scriptSkipped = markMigrationScriptSkipped({
    migrationsDir: migration.migrationsDir,
    migrationNumber: migration.migrationNumber,
    reason,
  });
  logger.success(
    `Recorded that migration ${styles.bold(formatMigrationNumber(migration.migrationNumber))} intentionally has no migration script`,
  );
  logger.info(`  Reason: ${scriptSkipped.reason}`);
}

/**
 * Report where db.pglite.ts landed, or why it was skipped.
 * @param {GeneratedMigration} migration - The migration written
 */
function printPgliteSchemaResult(migration: GeneratedMigration): void {
  if (migration.pgliteSchemaPath) {
    logger.info(`  PGlite schema: ${migration.pgliteSchemaPath}`);
  }
  if (migration.pgliteSchemaError) {
    logger.warn(`  PGlite schema skipped: ${migration.pgliteSchemaError}`);
  }
}

/**
 * Print the data-loss warnings of a namespace's changes.
 * @param {WarningChangeInfo[]} warnings - Changes that can lose data
 */
function printDataLossWarnings(warnings: WarningChangeInfo[]): void {
  if (warnings.length === 0) return;
  logger.newline();
  logger.warn(formatWarnings(warnings));
}

/**
 * Print a written migration other than a baseline or a field conversion.
 * @param {GeneratedMigration} migration - The migration written
 * @param {WarningChangeInfo[]} warnings - Its changes that can lose data
 * @param {GenerateView} view - How the command renders the run
 */
function printMigrationWritten(
  migration: GeneratedMigration,
  warnings: WarningChangeInfo[],
  view: GenerateView,
): void {
  const label = styles.bold(formatMigrationNumber(migration.migrationNumber));
  if (migration.kind === "dataOnly") {
    logger.success(`Generated data-only migration ${label}`);
    logger.info(`  Diff file: ${migration.diffPath}`);
    logger.info(`  Migration script: ${migration.migratePath}`);
    logger.info(`  DB types: ${migration.dbTypesPath}`);
    printPgliteSchemaResult(migration);
    logger.newline();
    logger.log("This migration carries no schema changes.");
    logger.log(
      "Edit the script to implement the data transformation before running 'tailor deploy'.",
    );
    return;
  }
  printDataLossWarnings(warnings);
  logger.success(`Generated migration ${label}`);
  logger.info(`  Diff file: ${migration.diffPath}`);
  if (migration.migratePath) {
    logger.info(`  Migration script: ${migration.migratePath}`);
    if (migration.dbTypesPath) {
      logger.info(`  DB types: ${migration.dbTypesPath}`);
      printPgliteSchemaResult(migration);
    }
    logger.newline();
    logger.log("A migration script was generated for breaking changes.");
    logger.log("Please review and edit the script before running 'tailor deploy'.");
  } else if (warnings.length > 0) {
    logger.newline();
    logger.log("Data loss is possible for this migration but no script was generated.");
    if (!view.interactive) printScriptCommands(migration, view.configPath);
  }
}

/**
 * Print what a generate run reports while it runs.
 * @param {MigrateGenerateProgressEvent} event - What the run reported
 * @param {GenerateView} view - How the command renders the run
 */
function printGenerateProgress(event: MigrateGenerateProgressEvent, view: GenerateView): void {
  switch (event.type) {
    case "noMigrationNamespaces":
      logger.warn("No TailorDB namespaces with migrations config found.");
      logger.info(
        'Add "migration: { directory: \\"./migrations\\" }" to your db config to enable migrations.',
      );
      return;
    case "namespaceStarted":
      logger.info(`Processing namespace: ${styles.bold(event.namespace)}`);
      return;
    case "serviceNotFound":
      logger.warn(`No TailorDB service found for namespace "${event.namespace}"`);
      return;
    case "migrationDirectoryDeleted":
      logger.success(`Deleted migration directory for ${styles.bold(event.namespace)}`);
      return;
    case "migrationDirectoriesCleared":
      if (event.namespaces.length === 0) {
        logger.info("No existing migration directories found.");
        return;
      }
      logger.newline();
      logger.info("Migration directories cleared. Generating initial snapshot...");
      logger.newline();
      return;
    case "noSchemaChanges":
      logger.info("No schema differences detected.");
      return;
    case "schemaChangesDetected":
      logger.newline();
      logger.log(formatMigrationDiff(event.diff));
      logger.newline();
      logger.info(`Summary: ${formatDiffSummary(event.diff)}`);
      return;
    case "unsupportedChangesDetected":
      for (const change of event.changes) {
        logger.newline();
        logger.error(`Unsupported change: ${change.tableName}.${change.fieldName}`);
        logger.error(`  ${change.reason}`);
      }
      if (event.changes.some((change) => change.showThreeStepHint)) {
        logger.newline();
        for (const line of getUnsupportedMigrationHintLines()) {
          logger.info(line);
        }
      }
      return;
    case "namespaceSkipped":
      logger.info(`Skipped the migration for namespace "${event.namespace}".`);
      return;
    case "baselineWritten":
      logger.success(`Generated initial schema snapshot`);
      logger.info(`  File: ${event.migration.schemaPath}`);
      logger.info(`  Tables: ${event.tableCount}`);
      logger.log("\nThis is the baseline schema. Future changes will be tracked as diffs.");
      return;
    case "migrationWritten":
      printMigrationWritten(event.migration, event.warnings, view);
      return;
    case "conversionWritten": {
      const { expand, contract } = event;
      printDataLossWarnings(event.warnings);
      logger.success(
        `Generated migrations ${styles.bold(formatMigrationNumber(expand.migrationNumber))} and ${styles.bold(
          formatMigrationNumber(contract.migrationNumber),
        )} to convert ${event.fields.join(", ")}`,
      );
      logger.info(`  Diff files: ${expand.diffPath}, ${contract.diffPath}`);
      if (expand.migratePath) {
        logger.info(`  Conversion script: ${expand.migratePath}`);
      }
      if (contract.migratePath) {
        logger.info(`  Copy script: ${contract.migratePath}`);
      }
      logger.newline();
      logger.info(
        `Edit the conversion in ${formatMigrationNumber(expand.migrationNumber)} before deploying. The copy script in ${formatMigrationNumber(
          contract.migrationNumber,
        )} is complete, though that migration also carries any other change in this run.`,
        { mode: "plain" },
      );
      logger.info("Both migrations are applied by 'tailor deploy'.", { mode: "plain" });
      return;
    }
    case "schemaChangesPending":
      logger.newline();
      logger.log(formatMigrationDiff(event.diff));
      logger.newline();
      return;
  }
}

/**
 * Open a generated migrate.ts in the configured editor, silently skipping
 * when no editor is configured, the run is not interactive, the file is
 * missing, or the editor fails.
 * @param {string} migrateFilePath - Path of the generated migration script
 * @returns {Promise<void>} Promise that resolves when the editor is closed or skipped
 */
async function openMigrationScriptInEditor(migrateFilePath: string): Promise<void> {
  const editor = getConfiguredEditorCommand();
  if (!editor || !canPrompt()) {
    return;
  }

  try {
    await fsPromises.access(migrateFilePath);
  } catch {
    return;
  }

  logger.newline();
  logger.info(`Opening ${path.basename(migrateFilePath)} in ${editor}...`);

  try {
    await openInConfiguredEditor(migrateFilePath);
  } catch {
    return;
  }
}

/**
 * CLI command definition for generate
 */
export const generateCommand = defineAppCommand({
  name: "generate",
  description:
    "Generate migration files by detecting schema differences between current local tables and the previous migration snapshot.",
  args: z.strictObject({
    ...confirmationArgs,
    ...configArg,
    name: arg(z.string().optional(), {
      alias: "n",
      description: "Optional description for the migration",
    }),
    init: arg(z.boolean().default(false), {
      description:
        "Delete existing migrations and start fresh (all namespaces with migrations configured, or only the one given by --namespace)",
    }),
    "data-only": arg(z.boolean().default(false), {
      description:
        "Create a migration with no schema changes whose migration script runs a standalone data transformation",
    }),
    namespace: arg(z.string().optional(), {
      description:
        "Target TailorDB namespace for --data-only (required if multiple namespaces exist), or the only namespace --init resets",
    }),
    rename: arg(z.array(z.string()).optional(), {
      description:
        'Record a field, table, or nested member rename instead of remove + add (format: "Table.oldField:newField", "OldTable:NewTable", or "Table.field.oldMember:newMember"; repeatable). Renames require a migration script that copies the data.',
    }),
    drop: arg(z.array(z.string()).optional(), {
      description:
        'Confirm that a removed field, table, or nested member is a genuine removal, not a rename (format: "Table.field", "Table", or "Table.field.member"; repeatable). Required in non-interactive runs for a removal with rename candidates.',
    }),
    "expand-contract": arg(z.array(z.string()).optional(), {
      description:
        'Convert a field type, or a single value into an array, through a temporary field (format: "Table.field"; repeatable). Generates two migrations.',
    }),
  }),
  run: async (args) => {
    logBetaWarning("tailordb migration");
    const view: GenerateView = { interactive: !args.yes && canPrompt(), configPath: args.config };
    const generated = await runGenerate(
      {
        configPath: args.config,
        name: args.name,
        init: args.init,
        dataOnly: args["data-only"],
        namespace: args.namespace,
        renames: parseRenameFlags(args.rename),
        drops: parseDropFlags(args.drop),
        expandContracts: args["expand-contract"]?.map(parseExpandContractOption),
        confirm: (request) => confirmAtTerminal(request, args.yes),
        onProgress: (event) => printGenerateProgress(event, view),
      },
      {
        formatInitHint: formatInitCommandHint,
        renameHint: RENAME_FLAG_HINT,
        ...(view.interactive
          ? {
              chooseRename: promptRename,
              offerConversion: promptConversion,
              acknowledgeNoScript: (migration: NoScriptMigration) =>
                promptNoScriptAcknowledgment(migration, args.config),
            }
          : {}),
      },
    );
    for (const migration of generated.migrations) {
      if ((migration.kind === "diff" || migration.kind === "dataOnly") && migration.migratePath) {
        await openMigrationScriptInEditor(migration.migratePath);
      }
    }
    if (generated.skippedNamespaces.length > 0) {
      logger.info(`Skipped: ${generated.skippedNamespaces.join(", ")}`);
    }
    printMutationResult(generated);
  },
});
