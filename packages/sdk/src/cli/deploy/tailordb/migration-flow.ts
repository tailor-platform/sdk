import {
  migrationCommandContext,
  type MigrationCommandContext,
} from "#/cli/tailordb/migrate/hints";
import {
  namespacedTableKey,
  type ApplyTracking,
  type GqlPermissionUndo,
  type MigrationPhaseSettings,
  type MigrationRestrictionState,
} from "./migration-execution";
import type { OperatorClient } from "#/cli/platform/client";
import type { ExpectedMigrationCheckpoint } from "#/cli/tailordb/migrate/remote-state";
import type { SchemaSnapshot } from "#/cli/tailordb/migrate/snapshot";
import type { PendingMigration } from "#/cli/tailordb/migrate/types";
import type { MigrationContext } from "./migration";
import type { MaintenanceTimeline } from "./migration-timing";
import type { ValidateAndDetectResult } from "./migration-validation";
import type { TailorDBChangeSet, TailorDBPlanResult } from "./plan";

export function deployCommandContext(
  context: TailorDBPlanResult["context"],
): MigrationCommandContext {
  return migrationCommandContext({
    workspaceId: context.workspaceId,
    profile: context.migrationRecoveryProfile,
    configPath: context.config.path,
  });
}

export interface MigrationFlowInput {
  client: OperatorClient;
  changeSet: TailorDBChangeSet;
  migrationContext: TailorDBPlanResult["context"];
  phaseSettings: MigrationPhaseSettings;
  validation: ValidateAndDetectResult;
  migrationsRequiringScripts: PendingMigration[];
  migrationCtx: MigrationContext | undefined;
  tracking: ApplyTracking;
}

export interface PendingMigrationIndex {
  firstByNamespace: Map<string, PendingMigration>;
  lastByNamespace: Map<string, PendingMigration>;
  deletedTables: Map<string, Set<string>>;
  /** `<namespace>/<table>` of every table in some pending migration's snapshot. */
  snapshotTableKeys: Set<string>;
}

export interface MigrationFlow extends MigrationFlowInput {
  migratingNamespaces: ReadonlySet<string>;
  pending: PendingMigrationIndex;
  /** Schema state before each namespace's first pending migration. */
  preMigrationSnapshots: Map<string, SchemaSnapshot>;
  /** Settings captured before this deploy restricted any table. */
  restrictionState: MigrationRestrictionState;
  /** Captured settings, with a maintenance mode an earlier deploy recorded released. */
  settingsBeforeMaintenanceMode: MigrationRestrictionState;
  timeline: MaintenanceTimeline | undefined;
}

/** What each migrating namespace's tables return to once the migrations settle. */
export interface RestorationState {
  snapshots: Map<string, SchemaSnapshot>;
  settings: MigrationRestrictionState;
  /** Checkpoint a namespace must still be at for its next migration to start and its tables to be restored. */
  checkpoints: Map<string, ExpectedMigrationCheckpoint>;
  skipped: Set<string>;
}

/** What a rollback could not revert, by kind. */
export interface RollbackLeftovers {
  /** Tables whose schema the rollback could not revert. */
  tables: string[];
  /** Tables whose GraphQL permission the rollback could not revert. */
  permissions: string[];
}

export interface MigrationRunLog {
  reached: Set<PendingMigration>;
  partial: Map<string, PendingMigration>;
  unrolledBack: ({ migration: PendingMigration } & RollbackLeftovers)[];
  touchedTables: { namespace: string; tables: ReadonlySet<string> }[];
  recordedNamespaces: Set<string>;
}

export interface MigrationAttempt {
  migration: PendingMigration;
  /** The last pending migration of the namespace. */
  finalMigration: PendingMigration;
  attemptedTables: Set<string>;
  inProgress: boolean;
  /** Whether an earlier deploy may have applied this migration's Pre-phase, recorded or not. */
  resumesPrePhase: boolean;
  runsSteps: boolean;
  runsMain: boolean;
  rollsBackOnFailure: boolean;
  gqlPermissionUndo: GqlPermissionUndo;
}

export type MigrationFailure = { error: unknown };

/**
 * The migration of a namespace whose Pre-phase an earlier deploy may have applied: the one
 * recorded as in progress, or the one an interrupted deploy left without recording it.
 * @param validation - Validation result of this deploy
 * @param namespace - TailorDB namespace
 * @returns The migration's number, or `undefined` when no earlier deploy left one
 */
export function migrationWithEarlierPrePhase(
  validation: ValidateAndDetectResult,
  namespace: string,
): number | undefined {
  return (
    validation.inProgressMigrations[namespace]?.number ??
    validation.interruptedMigrations[namespace]
  );
}

/**
 * The tables of a namespace's checkpoint that this deploy created because the workspace lacked
 * them, so the checkpoint alone says which settings and GraphQL permission they have.
 * @param flow - Migration flow
 * @param namespace - TailorDB namespace
 * @returns Names of the tables
 */
export function tablesCreatedFromCheckpoint(flow: MigrationFlow, namespace: string): Set<string> {
  const captured = flow.restrictionState.get(namespace);
  const { created } = flow.tracking.processedTables;
  return new Set(
    Object.keys(flow.preMigrationSnapshots.get(namespace)?.tables ?? {}).filter(
      (tableName) =>
        !captured?.has(tableName) && created.has(namespacedTableKey(namespace, tableName)),
    ),
  );
}
