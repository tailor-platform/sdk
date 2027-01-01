/**
 * Types for TailorDB migration execution
 */

import { randomUUID } from "node:crypto";
import { BinaryReader, WireType } from "@bufbuild/protobuf/wire";
import { Code, ConnectError } from "@connectrpc/connect";
import { SetMetadataRequestSchema } from "@tailor-platform/tailor-proto/metadata_pb";
import { withErrorDiagnostics } from "#/cli/errors/error-diagnostics";
import { requestFieldViolations } from "#/parser/proto-rules";
import { formatMigrationNumber } from "./migration-number";
import type { MigrationDiff } from "./diff-calculator";
import type { MigrationScriptForm } from "./script-form";

// ============================================================================
// Label Constants
// ============================================================================

/**
 * Maximum length for Kubernetes label values
 * Labels must match pattern: ^[a-z][a-z0-9_-]{0,62}
 */
export const MAX_LABEL_LENGTH = 63;

/**
 * Prefix added to migration numbers in labels (required because migration names start with numbers)
 */
const MIGRATION_LABEL_PREFIX = "m";

/**
 * Label key for storing migration state in TailorDB Service metadata
 *
 * **Beta:** This API may change in future releases.
 */
export const MIGRATION_LABEL_KEY = "sdk-migration";

/** Label key identifying which migration history ID is deployed. */
export const MIGRATION_HISTORY_LABEL_KEY = "sdk-migration-history";

/**
 * Label key naming the migration an earlier deploy left in progress: one that
 * runs as steps, which the next deploy resumes instead of treating the schema
 * as drift, or one whose `main` run has started and has not been settled. It
 * only names the migration right after the checkpoint, which counts as 0000
 * when unset; keep it that way by committing the checkpoint after every
 * migration and removing this label with every checkpoint write.
 */
export const MIGRATION_IN_PROGRESS_LABEL_KEY = "sdk-migration-in-progress";

/**
 * Label key naming the migration whose pre-migration schema changes a deploy may have started.
 * Write it before the first change of the migration, whatever the maintenance mode, and remove it
 * only once the tables have the schema of the checkpoint again.
 */
export const MIGRATION_PRE_PHASE_LABEL_KEY = "sdk-migration-pre-phase";

/** Suffix of an in-progress label value that names a `main` run rather than steps. */
const MAIN_RUN_LABEL_SUFFIX = "-main";

/** Label key holding the execution of the migration named by the in-progress label. */
export const MIGRATION_EXECUTION_LABEL_KEY = "sdk-migration-execution";

/**
 * Label key naming the checkpoint whose migrations committed while their
 * tables are still in maintenance mode, so the next deploy releases those
 * tables instead of treating their settings as drift.
 */
export const MAINTENANCE_MODE_LABEL_KEY = "sdk-maintenance-mode";

/**
 * Label key naming the checkpoint whose migration's table deletions have not
 * finished, so the next deploy deletes the tables that migration removed
 * instead of treating them as drift. Write it with the checkpoint and remove it
 * with every other checkpoint write.
 */
export const MIGRATION_CLEANUP_LABEL_KEY = "sdk-migration-cleanup";

/**
 * Whether a value can be a migration history ID, which is stored as a metadata label value.
 * @param value - Candidate history ID
 * @returns Whether the value is a non-empty label value the Platform accepts
 */
export function isMigrationHistoryId(value: string): boolean {
  return (
    value !== "" &&
    requestFieldViolations([SetMetadataRequestSchema.field.labels], {
      [MIGRATION_HISTORY_LABEL_KEY]: value,
    }).length === 0
  );
}

// ============================================================================
// Types
// ============================================================================

/**
 * Pending migration to be executed
 */
export interface PendingMigration {
  /** Migration number */
  number: number;
  /** Path to migration script file (may not exist on disk) */
  scriptPath: string;
  /** Whether a migration script file exists on disk for this migration */
  hasScript: boolean;
  /** How the script runs; null when there is no script */
  scriptForm: MigrationScriptForm | null;
  /** Path to diff file */
  diffPath: string;
  /** Namespace this migration belongs to */
  namespace: string;
  /** Migrations directory path */
  migrationsDir: string;
  /** Migration diff content */
  diff: MigrationDiff;
}

/** How a run executes a migration's script: `main` as one job, `steps` each step as its own job. */
export type MigrationRunKind = "main" | "steps";

/** A migration an earlier deploy left partially applied, or whose `main` run it left unsettled. */
export interface MigrationInProgress {
  number: number;
  /** The run to resume or settle; absent when the deploy stopped before recording it. */
  executionId?: string | undefined;
  /**
   * A deploy resumes a `steps` run; it does not resume a `main` run, which `migration resolve`
   * settles.
   */
  kind: MigrationRunKind;
}

/**
 * What the next deploy does with a multi-step migration an earlier deploy left in progress.
 *
 * **Beta:** This API may change in future releases.
 */
export interface InProgressMigration {
  namespace: string;
  migrationNumber: number;
  /**
   * - `resume`: it goes on from the first step that has not completed.
   * - `rerun`: it runs every step again. If the earlier run is still running, it waits for it first.
   * - `wait`: it takes the earlier run's result, after waiting for it when it is still running.
   * - `unknown`: the earlier run or the script could not be read.
   */
  nextDeploy: "resume" | "rerun" | "wait" | "unknown";
  message: string;
  /** What to do about what `message` says, when there is something to do. */
  suggestion?: string | undefined;
  /**
   * Steps the earlier run completed, by their names in it; for a `resume`, and a `rerun` whose
   * earlier run is available. Some may be missing from a `rerun` without `rerunSteps`.
   */
  completedSteps?: string[] | undefined;
  /** The step a `resume` goes on from; absent when every step completed. */
  resumesAt?: string | undefined;
  /** Why `resumesAt` failed in the earlier run, when it did and the Platform still has the error. */
  error?: string | undefined;
  /**
   * Completed steps a `rerun` runs again; a renamed one is only in `completedSteps`. Absent when
   * they are not all known: the earlier run is gone or still running, or a step's result could not
   * be read.
   */
  rerunSteps?: string[] | undefined;
  /**
   * Steps to skip so that none of `rerunSteps` runs again, with the ones already requested: the
   * entry of `namespace` in the `migrationSkipSteps` option, or `<namespace>/<step>` for each in
   * `--migration-skip-steps`. Leave out the steps that are safe to run twice: a skipped step does
   * not process rows written since it completed. Absent when `rerunSteps` is absent or empty.
   */
  migrationSkipSteps?: string[] | undefined;
}

// ============================================================================
// Label Helper Functions
// ============================================================================

/**
 * Sanitize migration number for use as label value
 * Label pattern: ^[a-z][a-z0-9_-]{0,62}
 * - Must start with lowercase letter (add prefix since migration numbers start with digits)
 * - Max 63 characters
 * @param {number} migrationNumber - Migration number to sanitize
 * @returns {string} Sanitized label value
 */
export function sanitizeMigrationLabel(migrationNumber: number): string {
  const sanitized = MIGRATION_LABEL_PREFIX + formatMigrationNumber(migrationNumber);
  return sanitized.slice(0, MAX_LABEL_LENGTH);
}

/**
 * Parse migration number from label value
 * @param {string} label - Label value (e.g., "m0001")
 * @returns {number | null} Parsed number or null if invalid
 */
export function parseMigrationLabelNumber(label: string): number | null {
  if (!label.startsWith(MIGRATION_LABEL_PREFIX)) return null;
  const numStr = label.slice(MIGRATION_LABEL_PREFIX.length);
  // Strict digits-only match: a malformed label (e.g. "m0001-extra") must
  // read as unset, not as migration 1. Same for numbers outside the
  // 0000-9999 directory range the migrations system supports.
  if (!/^\d+$/.test(numStr)) return null;
  const num = parseInt(numStr, 10);
  return num > 9999 ? null : num;
}

/**
 * Build the in-progress label value naming a migration.
 * @param migrationNumber - Migration left in progress
 * @param kind - How the recorded run executes the script
 * @returns Label value
 */
export function inProgressLabel(migrationNumber: number, kind: MigrationRunKind): string {
  const label = sanitizeMigrationLabel(migrationNumber);
  return kind === "main" ? `${label}${MAIN_RUN_LABEL_SUFFIX}` : label;
}

/**
 * Parse an in-progress label value written by {@link inProgressLabel}.
 * @param label - Label value
 * @returns The migration and how the recorded run executes its script, or null for malformed input
 */
export function parseInProgressLabel(
  label: string,
): { number: number; kind: MigrationRunKind } | null {
  const kind = label.endsWith(MAIN_RUN_LABEL_SUFFIX) ? "main" : "steps";
  const number = parseMigrationLabelNumber(
    kind === "main" ? label.slice(0, -MAIN_RUN_LABEL_SUFFIX.length) : label,
  );
  return number === null ? null : { number, kind };
}

/**
 * Parse and validate a migration history ID stored in metadata.
 * @param label - Metadata label value
 * @returns Valid history ID, or null for malformed input
 */
export function parseMigrationHistoryId(label: string): string | null {
  return isMigrationHistoryId(label) ? label : null;
}

/**
 * Encode a workflow execution id as a metadata label value.
 * @param executionId - Execution UUID
 * @returns Label value
 */
export function executionIdToLabel(executionId: string): string {
  return `e${executionId.replaceAll("-", "").toLowerCase()}`;
}

/**
 * Decode a workflow execution id written by {@link executionIdToLabel}.
 * @param label - Label value
 * @returns Execution UUID, or null for malformed input
 */
export function parseExecutionLabel(label: string): string | null {
  const match = /^e([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{12})$/.exec(label);
  return match ? match.slice(1).join("-") : null;
}

/**
 * Create a migration history ID that is valid as a metadata label value.
 * @returns New migration history ID
 */
export function createMigrationHistoryId(): string {
  return `h${randomUUID().replaceAll("-", "")}`;
}

// ============================================================================
// Error Helper Functions
// ============================================================================

/**
 * Whether the platform refused to make a field required because records have no value for it.
 * @param {unknown} error - Error to check
 * @returns {boolean} True for that refusal
 */
export function isRequiredFieldNullValuesError(error: unknown): error is ConnectError {
  return hasPreconditionViolation(error, "REQUIRED_FIELD_HAS_NULL_VALUES");
}

/**
 * Whether the platform refused to remove enum values from a field because records hold them.
 * @param {unknown} error - Error to check
 * @returns {boolean} True for that refusal
 */
export function isEnumValueInUseError(error: unknown): error is ConnectError {
  return hasPreconditionViolation(error, "ENUM_VALUE_IN_USE");
}

/**
 * Whether the platform refused a request with a precondition violation of the given type.
 * @param {unknown} error - Error to check
 * @param {string} violationType - `google.rpc.PreconditionFailure` violation type
 * @returns {boolean} True for that refusal
 */
function hasPreconditionViolation(error: unknown, violationType: string): error is ConnectError {
  return (
    error instanceof ConnectError &&
    error.code === Code.FailedPrecondition &&
    error.details.some(
      (detail) =>
        "type" in detail &&
        detail.type === "google.rpc.PreconditionFailure" &&
        preconditionViolationTypes(detail.value).includes(violationType),
    )
  );
}

/**
 * Violation types of an encoded google.rpc.PreconditionFailure, read from the wire format
 * (`violations` = 1, `Violation.type` = 1) since the SDK has no generated schema for it.
 * @param {Uint8Array} value - Encoded PreconditionFailure
 * @returns {string[]} Type of each violation
 */
function preconditionViolationTypes(value: Uint8Array): string[] {
  return lengthDelimitedFields(value, 1)
    .flatMap((violation) => lengthDelimitedFields(violation, 1))
    .map((type) => new TextDecoder().decode(type));
}

/**
 * Values of a length-delimited field in an encoded message.
 * @param {Uint8Array} message - Encoded message
 * @param {number} fieldNo - Field number
 * @returns {Uint8Array[]} Value of each occurrence of the field
 */
function lengthDelimitedFields(message: Uint8Array, fieldNo: number): Uint8Array[] {
  const reader = new BinaryReader(message);
  const values: Uint8Array[] = [];
  while (reader.pos < reader.len) {
    const [no, wireType] = reader.tag();
    if (no === fieldNo && wireType === WireType.LengthDelimited) values.push(reader.bytes());
    else reader.skip(wireType, no);
  }
  return values;
}

/** How to proceed after each precondition violation of a table write that the CLI recognizes. */
export interface PreconditionViolationSuggestions {
  /** Records have no value for a field the write makes required. */
  requiredFieldHasNullValues: string;
  /** Records hold enum values the write removes. */
  enumValueInUse: string;
}

/**
 * Rethrow a failed table write. When the Platform refused it with a precondition violation that
 * `suggestions` covers, the error gets a code and how to proceed.
 * @param {unknown} error - Failure of the table write
 * @param {PreconditionViolationSuggestions} suggestions - How to proceed after each refusal
 */
export function handlePreconditionViolation(
  error: unknown,
  suggestions: PreconditionViolationSuggestions,
): never {
  if (isRequiredFieldNullValuesError(error)) {
    withErrorDiagnostics(error, {
      code: "TAILORDB_REQUIRED_FIELD_HAS_NULL_VALUES",
      suggestion: suggestions.requiredFieldHasNullValues,
    });
  } else if (isEnumValueInUseError(error)) {
    withErrorDiagnostics(error, {
      code: "TAILORDB_ENUM_VALUE_IN_USE",
      suggestion: suggestions.enumValueInUse,
    });
  }
  throw error;
}

// ============================================================================
// Remote Schema Verification Types
// ============================================================================

/**
 * Type of schema drift detected between remote and local snapshot
 */
type SchemaDriftKind =
  | "type_missing_remote"
  | "type_missing_local"
  | "type_settings_mismatch"
  | "field_missing_remote"
  | "field_missing_local"
  | "field_mismatch"
  | "index_missing_remote"
  | "index_missing_local"
  | "index_mismatch"
  | "file_missing_remote"
  | "file_missing_local"
  | "file_mismatch"
  | "relationship_missing_remote"
  | "relationship_missing_local"
  | "relationship_mismatch"
  | "permission_mismatch"
  | "script_mismatch";

/**
 * Single schema drift item
 */
export interface SchemaDrift {
  tableName: string;
  kind: SchemaDriftKind;
  fieldName?: string | undefined;
  indexName?: string | undefined;
  fileName?: string | undefined;
  relationshipName?: string | undefined;
  relationshipType?: "forward" | "backward" | undefined;
  details: string;
}

/**
 * Reason why remote schema verification was skipped for a namespace
 */
export type RemoteSchemaVerificationSkipReason = "not_deployed" | "no_snapshot";

export interface MigrationCheckpointRepair {
  namespace: string;
  from: number;
  to: 0;
  fromHistoryId: string | null;
  toHistoryId: string;
}

/**
 * Diagnostic detail for {@link RemoteSchemaVerificationResult.checkpointMissingLocal} when the
 * cause is specifically an environment that fell behind before `migration rebaseline` ran: its
 * remote history still matches the pre-rebaseline history, but at a migration number other than
 * the one every environment was required to reach first.
 */
export interface RebaselinePendingInfo {
  replacedLatestMigration: number;
}

/**
 * Result of remote schema verification for a single namespace
 */
export interface RemoteSchemaVerificationResult {
  namespace: string;
  remoteMigrationNumber: number;
  /** Migration after which the next deploy runs the local ones, whether or not the schema drifted */
  pendingAfter: number;
  drifts: SchemaDrift[];
  hasDrift: boolean;
  /** Set when the remote migration checkpoint does not exist in the local migration history */
  checkpointMissingLocal?: boolean | undefined;
  /**
   * Set alongside `checkpointMissingLocal` when the cause is an environment that fell behind
   * before `migration rebaseline` ran, rather than a generic history mismatch.
   */
  rebaselinePending?: RebaselinePendingInfo | undefined;
  /** Set alongside `checkpointMissingLocal`: the latest local migration, or `null` when the local history has none */
  localLatestMigration?: number | null | undefined;
  /** Set alongside `checkpointMissingLocal`: whether the namespace records another migration history ID, or one that cannot be read */
  historyIdMismatch?: boolean | undefined;
  /** Set when a rebaseline replaced the checkpoint, whether or not the remote schema matched the local baseline */
  checkpointReplaced?: true | undefined;
  /** Safe checkpoint reset offered after the remote schema matched the local baseline */
  checkpointRepair?: Omit<MigrationCheckpointRepair, "namespace"> | undefined;
  /** Set when the namespace has tables but no migration checkpoint, so it was verified as checkpoint 0 */
  checkpointUnset?: true | undefined;
  /** Migration the namespace records as left in progress */
  migrationInProgress?: MigrationInProgress | undefined;
  /** Set when the namespace records a migration left in progress that cannot be read */
  migrationInProgressInvalid?: true | undefined;
  /**
   * Set when the caller accepts them and the namespace records that the deletions of its checkpoint's
   * migration did not finish: the tables that migration removed that remain, left out of `drifts`
   */
  unfinishedRemovals?: string[] | undefined;
  /**
   * Migration whose Pre-phase schema or maintenance mode a deploy left in place without
   * recording it as in progress; set only when the verification was asked to accept that
   */
  interruptedMigration?: number | undefined;
  /** Set when the namespace records its maintenance mode at the checkpoint, so tables in maintenance mode were compared without the settings it overrides */
  leftInMaintenanceMode?: true | undefined;
  /** Set when verification could not run (namespace not deployed, or no snapshot at the remote migration number) */
  skipped?: RemoteSchemaVerificationSkipReason | undefined;
}
