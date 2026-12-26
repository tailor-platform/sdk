import type { DeployLockHolder } from "#/cli/errors/warnings";
import type { GenerateUserTypesResult } from "#/cli/generate/type-generator";
import type { StaticWebsiteDeployProgressEvent } from "#/cli/staticwebsite/deploy";

/** The workspace a deploy applies to, as its progress events report it. */
export interface DeployWorkspaceSummary {
  id: string;
  name: string;
  region: string;
  organizationId: string;
  folderId?: string | undefined;
  folderName?: string | undefined;
}

/**
 * How a deploy came to use its workspace:
 * - `given`: `workspaceId`, the profile, or `TAILOR_PLATFORM_WORKSPACE_ID` named it.
 * - `saved`: every config's saved workspace selection names it.
 * - `linked`: some configs' saved selection names it; the others now save it too.
 * - `selected`: the user chose it when the CLI asked.
 * - `matched`: `createWorkspace` asked for a workspace that matches the only one there is.
 * - `created`: the deploy created it.
 */
export type DeployWorkspaceSelection =
  | "given"
  | "saved"
  | "linked"
  | "selected"
  | "matched"
  | "created";

/** Progress a deploy reports while it resolves its workspace. */
export type DeployWorkspaceProgressEvent =
  | {
      type: "workspaceResolved";
      workspace: DeployWorkspaceSummary;
      selection: DeployWorkspaceSelection;
    }
  | { type: "workspaceDefaultsApplied"; organizationId: string; folderId?: string | undefined };

/** What a deploy waits for before it builds: the workspace's deploy lock, then migration runs. */
export type DeployLockProgressEvent =
  | {
      type: "waitingForDeployLock";
      workspaceId: string;
      /** Left out when the Platform did not name the holder. */
      holder?: DeployLockHolder | undefined;
    }
  | {
      type: "waitingForMigrationRun";
      namespace: string;
      migrationNumber: number;
      executionId: string;
    };

/** Progress a deploy reports while it builds and records app ids. */
export type DeployBuildProgressEvent =
  | { type: "cacheCleaned" }
  | { type: "appIdRecorded"; key: string; id: string; movedFrom?: string | undefined }
  | { type: "appIdInjected"; configPath: string; id: string }
  | { type: "appIdMovedToLock"; key: string }
  | { type: "rebuildingForStaticWebsiteUrls" }
  | { type: "typeDefinitionsGenerated"; configPath: string; result: GenerateUserTypesResult };

/** Progress a deploy reports while it applies resources outside TailorDB migrations. */
export type DeployApplyProgressEvent =
  | { type: "customDomainTransferred"; domain: string; sourceWorkspaceId: string }
  | { type: "authConnectionCreated"; name: string }
  | { type: "replicationDestinationReady"; name: string; dataset: string }
  | {
      type: "staticWebsiteUploadProgress";
      staticWebsite: string;
      upload: StaticWebsiteDeployProgressEvent;
    };

/**
 * A stretch of the time TailorDB migrations keep tables in maintenance mode.
 *
 * **Beta:** This API may change in future releases.
 */
export type TailorDBMaintenancePhase =
  | "restrict"
  | "preMigration"
  | "jobSetup"
  | "waitingToStart"
  | "running"
  | "waitingOrRunning"
  | "jobCleanup"
  | "postMigration"
  | "remainingDeploy"
  | "restore";

/**
 * How long one migration script waited for its jobs to start and how long it ran.
 *
 * **Beta:** This API may change in future releases.
 */
export interface TailorDBMigrationScriptTiming {
  namespace: string;
  migrationNumber: number;
  /** Whether the script was seen running; when it was not, all of its time is in `waitingOrRunningMs`. */
  startObserved: boolean;
  waitingToStartMs: number;
  runningMs: number;
  /** Time when it could not be told whether the script was running. */
  waitingOrRunningMs: number;
}

/**
 * How long a deploy kept tables in maintenance mode while applying migrations, by phase.
 *
 * **Beta:** This API may change in future releases.
 */
export interface TailorDBMaintenanceReport {
  namespaces: string[];
  /** Length of the window, equal to the sum of `phases`. */
  maintenanceMs: number;
  phases: Record<TailorDBMaintenancePhase, number>;
  /** One entry per migration script that ran. */
  migrations: TailorDBMigrationScriptTiming[];
}

/**
 * Progress a deploy reports while it checks and runs TailorDB migrations.
 *
 * **Beta:** This API may change in future releases.
 */
export type TailorDBMigrationProgressEvent =
  | { type: "migrationInterrupted"; namespace: string; migrationNumber: number }
  | {
      type: "migrationScriptSkipAcknowledged";
      namespace: string;
      migrationNumber: number;
      acknowledgedAt: string;
      reason: string;
    }
  | {
      type: "pendingMigrationsFound";
      migrations: Array<{ namespace: string; migrationNumber: number; hasScript: boolean }>;
    }
  | { type: "migrationCheckpointReset"; namespace: string; previousMigrationNumber: number }
  | {
      type: "migrationLabelReconciled";
      namespace: string;
      migrationNumber: number;
      /** The checkpoint before, `null` when there was none; absent when it could not be read. */
      previousMigrationNumber?: number | null | undefined;
    }
  | { type: "dataMigrationsStarted"; count: number }
  | {
      type: "migrationMachineUserSelected";
      namespace: string;
      authNamespace: string;
      machineUser: string;
    }
  | { type: "migrationStarted"; namespace: string; migrationNumber: number }
  | {
      type: "migrationRunUpdated";
      namespace: string;
      migrationNumber: number;
      phase: "waitingToStart" | "running" | "waitingOrRunning";
      /** Time since the run entered `phase`. */
      phaseElapsedMs: number;
      /** Steps of a multi-step script that have completed, once the run reported them. */
      steps?: { completed: number; total: number } | undefined;
    }
  | { type: "migrationScriptStarted"; namespace: string; migrationNumber: number; waitedMs: number }
  | { type: "migrationRunStatusUnknown"; namespace: string; migrationNumber: number }
  | {
      type: "migrationRunStatusChanged";
      namespace: string;
      migrationNumber: number;
      executionStatus: string;
      jobs: Array<{ name: string; status: string }>;
    }
  | { type: "migrationRunStartUnobserved"; namespace: string; migrationNumber: number }
  | {
      type: "migrationNotice";
      namespace: string;
      migrationNumber: number;
      level: "info" | "warn";
      message: string;
      /** What to do about it, when there is something to do. */
      suggestion?: string | undefined;
    }
  | { type: "migrationRunEnded"; namespace: string; migrationNumber: number }
  | {
      type: "migrationSucceeded";
      namespace: string;
      migrationNumber: number;
      /** Whether its steps completed in an earlier run, which this deploy did not run again. */
      reusedEarlierRun: boolean;
      /** Whether the script was seen running; `waitedMs` and `ranMs` count only then. */
      startObserved: boolean;
      waitedMs: number;
      ranMs: number;
      /** Time when it could not be told whether the script was running. */
      unobservedMs: number;
      /** What the script logged. */
      logs: string;
    }
  | {
      type: "migrationFailed";
      namespace: string;
      migrationNumber: number;
      /** Whether the run was refused before it started because the namespace's checkpoint changed or could not be confirmed. */
      startRefused: boolean;
      /** What the script logged; left out when it logged nothing. */
      logs?: string;
    }
  | { type: "migrationOutcomeUnknown"; namespace: string; migrationNumber: number }
  | { type: "dataMigrationsCompleted"; count: number }
  | {
      type: "localDefinitionsApplied";
      namespace: string;
      /** The last pending migration, which the definitions differ from. */
      migrationNumber: number;
      tableNames: string[];
    }
  | { type: "maintenanceModeEnded"; report: TailorDBMaintenanceReport };

/**
 * What a deploy reports while it runs, discriminated by `type`:
 * - `abortReceived`: the deploy's `signal` aborted while the deploy was running; the deploy stops
 *   as the documentation of `signal` describes.
 * - `workspaceResolved`: the deploy chose its workspace; `selection` says how.
 * - `workspaceDefaultsApplied`: a workspace is about to be created in the organization (and
 *   folder) `tailor user update` set as the default.
 * - `waitingForDeployLock`: another run, `holder`, holds the workspace's deploy lock, and the deploy
 *   waits for it as long as `lockWaitTimeout` says; fires again when the holder changes.
 * - `waitingForMigrationRun`: a TailorDB migration's run that an earlier deploy started is still
 *   active, and the deploy waits for it before it builds.
 * - `cacheCleaned`: `cleanCache` removed the bundle cache.
 * - `appIdRecorded`: the deploy recorded an app id in `.github/tailor.lock`, generated or, with
 *   `movedFrom`, kept from the entry of an app directory that moved.
 * - `appIdInjected`: the deploy wrote a generated app id into a config.
 * - `appIdMovedToLock`: the deploy removed a config's app id after recording it in the lock.
 * - `typeDefinitionsGenerated`: the deploy generated a config's type definitions; `result` says
 *   whether it wrote them, and why not.
 * - `rebuildingForStaticWebsiteUrls`: a static website this deploy created is referenced by
 *   `env`, so the deploy rebuilds before applying the rest.
 * - `customDomainTransferred`: a custom domain moved here from another workspace.
 * - `authConnectionCreated`: an auth connection was created and needs authorizing.
 * - `replicationDestinationReady`: a TailorDB replication destination can write to its dataset.
 * - `staticWebsiteUploadProgress`: an `onDeployed` hook's publish of a static website made
 *   progress uploading its files.
 * - `migrationInterrupted`: an earlier deploy left a migration's pre-migration schema or
 *   maintenance mode in place without recording it as in progress, so this deploy runs it again
 *   from the start.
 * - `migrationScriptSkipAcknowledged`: a pending migration runs without a script, as recorded.
 * - `pendingMigrationsFound`: the plan found TailorDB migrations to apply.
 * - `migrationCheckpointReset`: the deploy reset a namespace's migration checkpoint to `0000`.
 * - `migrationLabelReconciled`: the deploy moved a namespace's migration checkpoint to its latest
 *   local migration, with no migration pending.
 * - `dataMigrationsStarted`: the deploy is about to run the migrations that have a script.
 * - `migrationMachineUserSelected`: the machine user that runs a namespace's migration scripts.
 * - `migrationStarted`: a migration's script is about to run.
 * - `migrationRunUpdated`: whether the script's run is waiting for a job, running, or cannot be
 *   told apart, and for how long; fires on each change and poll.
 * - `migrationScriptStarted`: the script was first seen running, after waiting `waitedMs`.
 * - `migrationRunStatusUnknown`: a poll could not tell whether the script is running.
 * - `migrationRunStatusChanged`: the status of the run's workflow execution or its jobs changed;
 *   the first poll reports the status it found.
 * - `migrationRunStartUnobserved`: the run ended without the script being seen running, so its
 *   time is not split into waiting and running.
 * - `migrationNotice`: a notice about a migration's run, such as resuming or replacing an earlier
 *   deploy's run. What the deploy does with an earlier run is reported with the plan, and again
 *   when the run starts; a `warn` notice is also in the result's `warnings`.
 * - `migrationRunEnded`: the deploy stopped running or waiting for a migration's script;
 *   `migrationSucceeded`, `migrationFailed`, or `migrationOutcomeUnknown` follows.
 * - `migrationSucceeded`: a migration's script completed.
 * - `migrationFailed`: a migration's script failed or did not start; the deploy throws its error,
 *   or, when its `signal` aborted, the signal's reason.
 * - `migrationOutcomeUnknown`: whether a migration's script completed could not be confirmed.
 * - `dataMigrationsCompleted`: every migration script of the deploy completed.
 * - `localDefinitionsApplied`: with `schemaCheck: false`, the deploy applied local table
 *   definitions that differ from the last pending migration.
 * - `maintenanceModeEnded`: TailorDB tables left maintenance mode; `report` says for how long.
 */
export type DeployProgressEvent =
  | { type: "abortReceived" }
  | DeployWorkspaceProgressEvent
  | DeployLockProgressEvent
  | DeployBuildProgressEvent
  | DeployApplyProgressEvent
  | TailorDBMigrationProgressEvent;
