/**
 * Script command for TailorDB migrations
 *
 * Adds a `migrate.ts` (and supporting `db.ts`) template to an existing
 * migration directory, optionally with a `migrate.test.ts` unit-test
 * scaffold. Useful for warning-tier changes where users may want to
 * write a custom data migration even though the change does not
 * automatically require one.
 */

import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import { arg } from "@politty/zod";
import * as path from "pathe";
import { z } from "zod";
import { configArg } from "#/cli/shared/args";
import { logBetaWarning } from "#/cli/shared/beta";
import { defineAppCommand } from "#/cli/shared/command";
import { configOf } from "#/cli/shared/config-file";
import { loadConfigFile } from "#/cli/shared/config-loader";
import { effectiveDateDefault } from "#/cli/shared/date-default";
import { getConfiguredEditorCommand, openInConfiguredEditor } from "#/cli/shared/editor";
import { CLIError } from "#/cli/shared/errors";
import { logger, styles } from "#/cli/shared/logger";
import { printMutationResult } from "#/cli/shared/mutation-result";
import { canPrompt } from "#/cli/shared/prompt";
import { KyselyGeneratorID } from "#/plugin/builtin/kysely-type/index";
import { resolvePluginConfig } from "#/plugin/get-plugin-config";
import { assertDefined } from "#/utils/assert";
import {
  getNamespacesWithMigrations,
  migrationConfigNotFoundError,
  type NamespaceWithMigrations,
} from "./config";
import { parseMigrationNumberArg } from "./migration-number";
import {
  generateMigrationPgliteSchema,
  tryWritePgliteSchemaFile,
  writeMigrationTypeFiles,
} from "./pglite-schema-generator";
import { analyzeMigrationScript } from "./script-form";
import {
  formatMigrationNumber,
  getMigrationFilePath,
  loadDiff,
  reconstructSnapshotFromMigrations,
  INITIAL_SCHEMA_NUMBER,
} from "./snapshot";
import {
  generateMigrationPgliteTestScript,
  generateMigrationScript,
  generateMigrationTestScript,
} from "./template-generator";
import type { EffectiveDateDefault } from "#/runtime/types";
import type { ScriptSkippedInfo } from "./diff-calculator";

interface ScriptOptions {
  configPath?: string | undefined;
  number: string;
  namespace?: string | undefined;
  noScript?: boolean | undefined;
  reason?: string | undefined;
  withTest?: boolean | undefined;
}

export interface MarkScriptSkippedOptions {
  migrationsDir: string;
  migrationNumber: number;
  reason: string;
}

export interface AddMigrationScriptFilesOptions {
  migrationsDir: string;
  migrationNumber: number;
  withTest?: boolean | undefined;
  /** Whether the project has `@electric-sql/pglite` installed; gates the PGlite test scaffold. */
  pgliteAvailable?: boolean | undefined;
  /**
   * Whether date/datetime/time fields in db.ts resolve to their Temporal column types
   * instead of their `Date`/`string` defaults. Should match whatever `kyselyTypePlugin`
   * was configured with. Defaults to `false`.
   */
  temporal?: boolean | undefined;
  /** Representation applied to `t` date fields that omit `as`; recorded in `diff.json`. */
  dateDefault?: EffectiveDateDefault | undefined;
}

export interface AddMigrationScriptFilesResult {
  /** Created migrate.ts path; undefined when the script already existed. */
  migratePath?: string | undefined;
  /** Created db.ts path; undefined when the script already existed. */
  dbTypesPath?: string | undefined;
  /** Created db.pglite.ts path; undefined when it already existed or could not be generated. */
  pgliteSchemaPath?: string | undefined;
  /** Why db.pglite.ts could not be generated */
  pgliteSchemaError?: string | undefined;
  /** Created migrate.test.ts path; undefined unless withTest was set. */
  testPath?: string | undefined;
  /** Created migrate.pglite.test.ts path; undefined unless withTest was set and PGlite is available. */
  pgliteTestPath?: string | undefined;
  /** True when this run was asked for a PGlite test that migrate.pglite.test.ts did not already have. */
  pgliteTestRequested?: boolean | undefined;
  /** True when this run removed a recorded --no-script acknowledgment. */
  clearedScriptSkip?: boolean | undefined;
}

/**
 * Record in diff.json that a migration requiring a script, or one with
 * data-loss warnings, intentionally has none.
 * @param {MarkScriptSkippedOptions} options - Target migration and skip reason
 * @returns {ScriptSkippedInfo} The recorded acknowledgment
 */
export function markMigrationScriptSkipped(options: MarkScriptSkippedOptions): ScriptSkippedInfo {
  const { migrationsDir, migrationNumber, reason } = options;
  const label = formatMigrationNumber(migrationNumber);
  const normalizedReason = reason.trim();
  if (!normalizedReason) {
    throw CLIError({
      code: "MIGRATION_SCRIPT_REASON_REQUIRED",
      message: "Migration script skip reason must not be empty.",
      command: "tailordb migration script",
    });
  }

  const diffPath = getMigrationFilePath(migrationsDir, migrationNumber, "diff");
  if (!fs.existsSync(diffPath)) {
    throw CLIError({
      code: "MIGRATION_NOT_FOUND",
      message: `Migration ${label} not found in ${migrationsDir}. Expected ${diffPath}.`,
    });
  }

  const diff = loadDiff(diffPath);
  if (!diff.requiresMigrationScript && !diff.hasWarnings) {
    throw CLIError({
      code: "MIGRATION_SCRIPT_NOT_REQUIRED",
      message: `Migration ${label} does not require a migration script and has no data-loss warnings; nothing to skip.`,
    });
  }
  if (diff.scriptSkipped) {
    throw CLIError({
      code: "MIGRATION_SCRIPT_SKIP_EXISTS",
      message:
        `Migration ${label} already has a script skip recorded ` +
        `(${diff.scriptSkipped.acknowledgedAt}: ${diff.scriptSkipped.reason}).`,
    });
  }

  const migratePath = getMigrationFilePath(migrationsDir, migrationNumber, "migrate");
  if (fs.existsSync(migratePath)) {
    throw CLIError({
      code: "MIGRATION_SCRIPT_EXISTS",
      message: `Migration script exists at ${migratePath}.`,
      suggestion: "Delete migrate.ts first if this migration should run without a script.",
    });
  }

  const scriptSkipped: ScriptSkippedInfo = {
    reason: normalizedReason,
    acknowledgedAt: new Date().toISOString(),
  };

  // Edit the raw JSON so keys unknown to this SDK version survive the rewrite.
  const raw = JSON.parse(fs.readFileSync(diffPath, "utf-8")) as Record<string, unknown>;
  raw.scriptSkipped = scriptSkipped;
  fs.writeFileSync(diffPath, JSON.stringify(raw, null, 2));

  return scriptSkipped;
}

/**
 * Remove a script skip acknowledgment after a real migration script is created.
 * @param diffPath - Migration diff file to update
 */
export function clearMigrationScriptSkipped(diffPath: string): void {
  const raw = JSON.parse(fs.readFileSync(diffPath, "utf-8")) as Record<string, unknown>;
  if (!Object.hasOwn(raw, "scriptSkipped")) return;
  delete raw.scriptSkipped;
  fs.writeFileSync(diffPath, JSON.stringify(raw, null, 2));
}

/**
 * Create migration script files (migrate.ts, db.ts, db.pglite.ts, and optionally
 * migrate.test.ts plus migrate.pglite.test.ts) in an existing migration
 * directory. With withTest, existing tests are kept and only the missing ones
 * are added; an existing migrate.ts is kept as well, with only a missing
 * db.pglite.ts written beside it. An existing migrate.ts clears a stale
 * --no-script acknowledgment instead of failing.
 * @param {AddMigrationScriptFilesOptions} options - Target migration and file selection
 * @returns {Promise<AddMigrationScriptFilesResult>} Paths of the created files
 */
export async function addMigrationScriptFiles(
  options: AddMigrationScriptFilesOptions,
): Promise<AddMigrationScriptFilesResult> {
  const {
    migrationsDir,
    migrationNumber,
    withTest = false,
    pgliteAvailable = false,
    temporal = false,
    dateDefault = "legacy",
  } = options;
  const label = formatMigrationNumber(migrationNumber);

  const diffPath = getMigrationFilePath(migrationsDir, migrationNumber, "diff");
  if (!fs.existsSync(diffPath)) {
    throw CLIError({
      code: "MIGRATION_NOT_FOUND",
      message: `Migration ${label} not found in ${migrationsDir}. Expected ${diffPath}.`,
    });
  }

  const diff = loadDiff(diffPath);
  const migratePath = getMigrationFilePath(migrationsDir, migrationNumber, "migrate");
  const migrateExists = fs.existsSync(migratePath);
  const result: AddMigrationScriptFilesResult = {};

  if (migrateExists && diff.scriptSkipped) {
    // Deploy refuses to run while both a --no-script acknowledgment and
    // migrate.ts exist; clearing the stale record here is the remediation.
    clearMigrationScriptSkipped(diffPath);
    result.clearedScriptSkip = true;
    if (!withTest) return result;
  } else if (migrateExists && !withTest) {
    throw CLIError({
      code: "MIGRATION_SCRIPT_EXISTS",
      message: `Migration script already exists at ${migratePath}.`,
    });
  }

  const testPath = getMigrationFilePath(migrationsDir, migrationNumber, "test");
  const pgliteTestPath = getMigrationFilePath(migrationsDir, migrationNumber, "pgliteTest");
  const pgliteSchemaPath = getMigrationFilePath(migrationsDir, migrationNumber, "pgliteSchema");
  // Existing tests are kept; only the requested ones that are missing are added.
  const writeUnitTest = withTest && !fs.existsSync(testPath);
  const pgliteTestExists = fs.existsSync(pgliteTestPath);
  const pgliteTestRequested = withTest && pgliteAvailable && !pgliteTestExists;
  const pgliteSchemaMissing = withTest && !fs.existsSync(pgliteSchemaPath);
  const addsOnlyPgliteFiles = migrateExists && !result.clearedScriptSkip && !writeUnitTest;
  if (addsOnlyPgliteFiles && !pgliteTestRequested && !pgliteSchemaMissing) {
    throw CLIError({
      code: "MIGRATION_TEST_EXISTS",
      message: pgliteAvailable
        ? `Migration tests already exist at ${testPath} and ${pgliteTestPath}.`
        : `Migration test already exists at ${testPath}.`,
    });
  }

  if (migrateExists && withTest) {
    const dbTypesPath = getMigrationFilePath(migrationsDir, migrationNumber, "db");
    if (!fs.existsSync(dbTypesPath)) {
      throw CLIError({
        code: "GENERATED_TYPES_NOT_FOUND",
        message: `Generated types not found at ${dbTypesPath}.`,
        suggestion: "The migration tests import Database from ./db; restore db.ts first.",
      });
    }
  }

  // db.ts and db.pglite.ts are built from the schema state immediately before
  // this migration. Resolved before anything is written so a broken history
  // leaves no half-created migration behind.
  const needsPreviousSnapshot = !migrateExists || pgliteSchemaMissing;
  const previousSnapshot = needsPreviousSnapshot
    ? reconstructSnapshotFromMigrations(migrationsDir, migrationNumber - 1)
    : null;
  if (needsPreviousSnapshot && !previousSnapshot) {
    throw CLIError({
      code: "MIGRATION_HISTORY_INVALID",
      message: `Could not reconstruct previous schema for migration ${label}.`,
      suggestion: `Make sure migration ${INITIAL_SCHEMA_NUMBER} exists.`,
    });
  }

  const pgliteSchemaRequired = pgliteSchemaMissing && (pgliteTestExists || addsOnlyPgliteFiles);
  if (pgliteSchemaRequired && previousSnapshot) {
    try {
      generateMigrationPgliteSchema(previousSnapshot, diff);
    } catch (error) {
      throw CLIError({
        code: "MIGRATION_PGLITE_SCHEMA_UNSUPPORTED",
        message: `Could not generate ${pgliteSchemaPath}: ${error instanceof Error ? error.message : String(error)}`,
        suggestion: pgliteTestExists
          ? "migrate.pglite.test.ts imports ./db.pglite; write db.pglite.ts by hand or delete migrate.pglite.test.ts."
          : undefined,
        cause: error,
      });
    }
  }

  const scriptKind = migrateExists ? analyzeMigrationScript(migratePath).kind : "steps";

  if (!migrateExists && previousSnapshot) {
    await fsPromises.writeFile(migratePath, generateMigrationScript(diff));
    result.migratePath = migratePath;
    const typeFiles = await writeMigrationTypeFiles({
      previousSnapshot,
      diff,
      migrationsDir,
      migrationNumber,
      temporal,
      dateDefault,
    });
    result.dbTypesPath = typeFiles.dbTypesPath;
    result.pgliteSchemaPath = typeFiles.pgliteSchemaPath;
    result.pgliteSchemaError = typeFiles.pgliteSchemaError;
    clearMigrationScriptSkipped(diffPath);
    if (diff.scriptSkipped) result.clearedScriptSkip = true;
  } else if (withTest && previousSnapshot) {
    // Restores the db.pglite.ts that an existing script's tests import.
    Object.assign(
      result,
      await tryWritePgliteSchemaFile(previousSnapshot, diff, migrationsDir, migrationNumber),
    );
  }

  if (writeUnitTest) {
    // Re-read: writeMigrationTypeFiles may have just recorded the runtime modes.
    await fsPromises.writeFile(
      testPath,
      generateMigrationTestScript(loadDiff(diffPath), scriptKind),
    );
    result.testPath = testPath;
  }
  result.pgliteTestRequested = pgliteTestRequested;
  // The PGlite scaffold imports ./db.pglite, so it is only written when that file exists.
  if (pgliteTestRequested && fs.existsSync(pgliteSchemaPath)) {
    await fsPromises.writeFile(
      pgliteTestPath,
      generateMigrationPgliteTestScript(loadDiff(diffPath), scriptKind),
    );
    result.pgliteTestPath = pgliteTestPath;
  }

  return result;
}

/**
 * Whether the project has installed `@electric-sql/pglite` for PGlite-backed
 * tests: a `node_modules` on the way up from the migrations directory holds it.
 * @param migrationsDir - Migrations directory of the project
 * @returns True when the package is installed
 */
export function isPgliteAvailable(migrationsDir: string): boolean {
  let dir = path.resolve(migrationsDir);
  for (;;) {
    if (fs.existsSync(path.join(dir, "node_modules", "@electric-sql", "pglite", "package.json"))) {
      return true;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

/**
 * Add a migrate.ts template to an existing migration directory.
 * @param {ScriptOptions} options - Command options
 */
async function script(options: ScriptOptions): Promise<void> {
  logBetaWarning("tailordb migration");

  const migrationNumber = parseMigrationNumberArg(options.number);

  if (migrationNumber === INITIAL_SCHEMA_NUMBER) {
    throw CLIError({
      code: "MIGRATION_SCRIPT_NOT_ALLOWED",
      message: `Migration ${options.number} is the initial schema snapshot and cannot have a migration script.`,
    });
  }

  const loaded = await loadConfigFile(options.configPath);
  const { plugins } = loaded;
  const config = configOf(loaded);
  const configDir = path.dirname(config.path);
  const temporal = resolvePluginConfig(plugins, KyselyGeneratorID)?.temporal ?? false;
  const dateDefault = effectiveDateDefault(config);

  const namespacesWithMigrations = getNamespacesWithMigrations(config, configDir);
  if (namespacesWithMigrations.length === 0) {
    throw migrationConfigNotFoundError();
  }

  const targetNamespace = resolveTargetNamespace(namespacesWithMigrations, options.namespace);
  const { migrationsDir } = assertDefined(
    namespacesWithMigrations.find((ns) => ns.namespace === targetNamespace),
    "namespace with migrations not found",
  );

  if (options.noScript) {
    if (options.withTest) {
      throw CLIError({
        code: "MIGRATION_SCRIPT_OPTIONS_CONFLICT",
        message: "--with-test cannot be used together with --no-script.",
        command: "tailordb migration script",
      });
    }
    const reason = options.reason?.trim();
    if (!reason) {
      throw CLIError({
        code: "MIGRATION_SCRIPT_REASON_REQUIRED",
        message: "--reason is required with --no-script.",
        command: "tailordb migration script",
      });
    }
    const scriptSkipped = markMigrationScriptSkipped({
      migrationsDir,
      migrationNumber,
      reason,
    });
    logger.success(
      `Recorded that migration ${styles.bold(options.number)} in namespace ${styles.bold(targetNamespace)} intentionally has no migration script`,
    );
    const diffPath = getMigrationFilePath(migrationsDir, migrationNumber, "diff");
    logger.info(`  Reason: ${scriptSkipped.reason}`);
    logger.info(`  Diff file: ${diffPath}`);
    printMutationResult({
      changed: true,
      namespace: targetNamespace,
      migrationNumber,
      scriptSkipped: { reason: scriptSkipped.reason, acknowledgedAt: scriptSkipped.acknowledgedAt },
      diffPath,
    });
    return;
  }
  if (options.reason !== undefined) {
    throw CLIError({
      code: "MIGRATION_SCRIPT_OPTIONS_CONFLICT",
      message: "--reason can only be used together with --no-script.",
      command: "tailordb migration script",
    });
  }

  const pgliteAvailable = isPgliteAvailable(migrationsDir);
  const result = await addMigrationScriptFiles({
    migrationsDir,
    migrationNumber,
    withTest: options.withTest,
    pgliteAvailable,
    temporal,
    dateDefault,
  });
  printMutationResult({
    changed: Boolean(
      result.clearedScriptSkip ||
      result.migratePath ||
      result.pgliteSchemaPath ||
      result.testPath ||
      result.pgliteTestPath,
    ),
    namespace: targetNamespace,
    migrationNumber,
    migratePath: result.migratePath ?? null,
    dbTypesPath: result.dbTypesPath ?? null,
    pgliteSchemaPath: result.pgliteSchemaPath ?? null,
    pgliteSchemaError: result.pgliteSchemaError ?? null,
    testPath: result.testPath ?? null,
    pgliteTestPath: result.pgliteTestPath ?? null,
    clearedScriptSkip: result.clearedScriptSkip ?? false,
  });

  if (result.clearedScriptSkip && !result.migratePath) {
    logger.success(
      `Cleared the stale script skip record for migration ${styles.bold(options.number)} in namespace ${styles.bold(targetNamespace)}`,
    );
    if (
      !result.testPath &&
      !result.pgliteTestRequested &&
      !result.pgliteSchemaPath &&
      !result.pgliteSchemaError
    ) {
      logger.info(
        `  Migration script: ${getMigrationFilePath(migrationsDir, migrationNumber, "migrate")}`,
      );
      return;
    }
  }

  const testCount = [result.testPath, result.pgliteTestPath].filter(Boolean).length;
  const added = [
    result.migratePath && "migration script",
    testCount > 0 && (testCount > 1 ? "migration tests" : "migration test"),
    !result.migratePath && result.pgliteSchemaPath && "PGlite schema",
  ]
    .filter(Boolean)
    .join(" and ");
  const target = `for migration ${styles.bold(options.number)} in namespace ${styles.bold(targetNamespace)}`;
  if (added) {
    logger.success(`Added ${added} ${target}`);
  } else {
    logger.warn(`Added no files ${target}`);
  }
  if (result.migratePath) {
    logger.info(`  Migration script: ${result.migratePath}`);
    logger.info(`  DB types: ${result.dbTypesPath}`);
  }
  if (result.pgliteSchemaPath) {
    logger.info(`  PGlite schema: ${result.pgliteSchemaPath}`);
  }
  if (result.pgliteSchemaError) {
    logger.warn(`  PGlite schema skipped: ${result.pgliteSchemaError}`);
  }
  if (result.testPath) {
    logger.info(`  Migration test: ${result.testPath}`);
  }
  if (result.pgliteTestPath) {
    logger.info(`  PGlite test: ${result.pgliteTestPath}`);
  } else if (result.testPath && !pgliteAvailable) {
    logger.info(
      "  Install @electric-sql/pglite as a devDependency to also scaffold a PGlite test (migrate.pglite.test.ts).",
    );
  } else if (result.pgliteTestRequested && result.pgliteSchemaError) {
    logger.info("  PGlite test skipped: it needs the db.pglite.ts that could not be generated.");
  }

  logger.newline();
  if (result.migratePath) {
    logger.log("Edit the script to implement your data migration logic.");
    logger.log("It will be executed by 'tailor deploy' between Pre and Post phases.");
  }
  if (result.testPath) {
    logger.log("Fill in the test with the rows to stage and the statements to assert.");
  }

  const fileToOpen = result.migratePath ?? result.testPath;
  if (!fileToOpen) return;

  const editor = getConfiguredEditorCommand();
  if (!editor || !canPrompt()) return;

  logger.newline();
  logger.info(`Opening ${path.basename(fileToOpen)} in ${editor}...`);
  try {
    await openInConfiguredEditor(fileToOpen);
  } catch {
    return;
  }
}

/**
 * Resolve the namespace a single-namespace operation targets: the requested
 * one when given, the only configured one otherwise.
 * @param {NamespaceWithMigrations[]} namespacesWithMigrations - Namespaces with migrations config
 * @param {string} [requested] - Namespace requested via --namespace
 * @returns {string} Target namespace
 */
export function resolveTargetNamespace(
  namespacesWithMigrations: NamespaceWithMigrations[],
  requested?: string,
): string {
  if (requested) {
    if (!namespacesWithMigrations.some((ns) => ns.namespace === requested)) {
      throw CLIError({
        code: "TAILORDB_NAMESPACE_NOT_FOUND",
        message: `Namespace "${requested}" not found or does not have migrations configured`,
      });
    }
    return requested;
  }
  if (namespacesWithMigrations.length === 1) {
    const [ns] = namespacesWithMigrations;
    return assertDefined(ns, "namespace with migrations missing").namespace;
  }
  throw CLIError({
    code: "MIGRATION_NAMESPACE_REQUIRED",
    message: `Multiple TailorDB services found. Please specify namespace with --namespace flag: ${namespacesWithMigrations.map((ns) => ns.namespace).join(", ")}`,
    command: "tailordb migration script",
  });
}

export const scriptCommand = defineAppCommand({
  name: "script",
  description:
    "Add a migration script (migrate.ts) template to an existing migration directory, or record with --no-script that a migration intentionally has none.",
  notes: `When \`migrate.ts\` already exists, running the command clears a previously recorded \`--no-script\` acknowledgment, and \`--with-test\` adds only the tests that do not exist yet (writing \`db.pglite.ts\` if it is missing). \`migrate.pglite.test.ts\` is scaffolded only when \`@electric-sql/pglite\` is installed in the project.`,
  args: z.strictObject({
    ...configArg,
    number: arg(z.string(), {
      positional: true,
      description: "Migration number to add a script to (e.g., 0001 or 1)",
    }),
    namespace: arg(z.string().optional(), {
      alias: "n",
      description: "Target TailorDB namespace (required if multiple namespaces exist)",
    }),
    "no-script": arg(z.boolean().optional(), {
      description:
        "Record that this migration intentionally runs without a migration script (requires --reason)",
    }),
    reason: arg(z.string().optional(), {
      description: "Reason why no migration script is needed (used with --no-script)",
    }),
    "with-test": arg(z.boolean().optional(), {
      description: "Also add the migrate.test.ts and migrate.pglite.test.ts scaffolds",
    }),
  }),
  run: async (args) => {
    await script({
      configPath: args.config,
      number: args.number,
      namespace: args.namespace,
      noScript: args["no-script"],
      reason: args.reason,
      withTest: args["with-test"],
    });
  },
});
