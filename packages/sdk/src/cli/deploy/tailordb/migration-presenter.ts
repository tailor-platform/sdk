import { describeMigrationCheckpoint } from "#/cli/tailordb/migrate/remote-state";
import { formatMigrationNumber } from "#/cli/tailordb/migrate/snapshot";
import { logger, styles } from "#/cli/ui/logger";
import { spinner, type Spinner } from "#/cli/ui/spinner";
import { formatDuration, formatMaintenanceSummary } from "./migration-timing";
import type { DeployProgressEvent, TailorDBMigrationProgressEvent } from "../progress-events";

const MIGRATION_EVENT_TYPES: Record<TailorDBMigrationProgressEvent["type"], true> = {
  migrationInterrupted: true,
  migrationScriptSkipAcknowledged: true,
  pendingMigrationsFound: true,
  migrationCheckpointReset: true,
  migrationLabelReconciled: true,
  dataMigrationsStarted: true,
  migrationMachineUserSelected: true,
  migrationStarted: true,
  migrationRunUpdated: true,
  migrationScriptStarted: true,
  migrationRunStatusUnknown: true,
  migrationRunStatusChanged: true,
  migrationRunStartUnobserved: true,
  migrationNotice: true,
  migrationRunEnded: true,
  migrationSucceeded: true,
  migrationFailed: true,
  migrationOutcomeUnknown: true,
  dataMigrationsCompleted: true,
  localDefinitionsApplied: true,
  maintenanceModeEnded: true,
};

/**
 * Whether a deploy's progress event is one of its TailorDB migrations'.
 * @param event - Event a deploy reported
 * @returns True for an event {@link createMigrationProgressRenderer} renders
 */
export function isTailorDBMigrationProgressEvent(
  event: DeployProgressEvent,
): event is TailorDBMigrationProgressEvent {
  return Object.hasOwn(MIGRATION_EVENT_TYPES, event.type);
}

interface MigrationRef {
  namespace: string;
  migrationNumber: number;
}

function labelOf(migration: MigrationRef): string {
  return `${migration.namespace}/${formatMigrationNumber(migration.migrationNumber)}`;
}

type RunUpdate = Extract<TailorDBMigrationProgressEvent, { type: "migrationRunUpdated" }>;

function runText(event: RunUpdate): string {
  const migrationLabel = labelOf(event);
  const steps = event.steps
    ? `${event.steps.completed}/${event.steps.total} steps completed, `
    : "";
  const progress = `(${steps}${formatDuration(event.phaseElapsedMs)})`;
  return event.phase === "running"
    ? `Running migration ${migrationLabel} ${progress}...`
    : event.phase === "waitingOrRunning"
      ? `Executing migration ${migrationLabel} ${progress}...`
      : `Waiting for a job of migration ${migrationLabel} to start ${progress}...`;
}

type Succeeded = Extract<TailorDBMigrationProgressEvent, { type: "migrationSucceeded" }>;

function succeededText(event: Succeeded): string {
  const migrationLabel = labelOf(event);
  if (event.reusedEarlierRun) {
    return `Steps of migration ${migrationLabel} completed in an earlier run and were not run again`;
  }
  const timing = [
    ...(event.startObserved
      ? [
          `waiting to start ${formatDuration(event.waitedMs)}`,
          `running ${formatDuration(event.ranMs)}`,
        ]
      : []),
    ...(event.unobservedMs > 0
      ? [`waiting to start or running ${formatDuration(event.unobservedMs)}`]
      : []),
  ].join(", ");
  return `Migration ${migrationLabel} completed successfully${timing ? ` (${timing})` : ""}`;
}

/**
 * Print a deploy's TailorDB migration progress at the terminal: a spinner while a migration's
 * script runs, paused for the lines printed meanwhile, and a line for every other event. Create one
 * per deploy, since it keeps the spinner of the migration that is running.
 * @returns Prints one event
 */
export function createMigrationProgressRenderer(): (event: TailorDBMigrationProgressEvent) => void {
  let sp: Spinner | undefined;
  const aside = (write: () => void) => {
    sp?.stop();
    write();
    sp?.start();
  };
  const debug = (message: string) => {
    if (logger.verbose) aside(() => logger.debug(message));
  };
  const settle = (): Spinner => {
    const settled = sp ?? spinner();
    sp = undefined;
    return settled;
  };

  return (event) => {
    switch (event.type) {
      case "migrationInterrupted":
        logger.info(
          `An earlier deploy left the pre-migration schema or maintenance mode of migration ${labelOf(event)} in place without recording it as in progress; this deploy runs it again from the start.`,
        );
        return;
      case "migrationScriptSkipAcknowledged":
        logger.info(
          `Migration ${labelOf(event)} runs without a script (skip acknowledged at ${event.acknowledgedAt}: ${event.reason})`,
        );
        return;
      case "pendingMigrationsFound": {
        const withScripts = event.migrations.filter((migration) => migration.hasScript).length;
        const withoutScripts = event.migrations.length - withScripts;
        logger.newline();
        logger.info(`${event.migrations.length} pending migration(s) will be applied:`);
        if (withoutScripts > 0) {
          logger.info(
            `  • ${withoutScripts} schema change(s) (applied automatically with schema deployment)`,
            { mode: "plain" },
          );
        }
        if (withScripts > 0) {
          logger.info(
            `  • ${withScripts} data migration(s) (requires migration script execution)`,
            { mode: "plain" },
          );
        }
        return;
      }
      case "migrationCheckpointReset":
        logger.info(
          `Migration checkpoint for namespace ${event.namespace} reset: ${formatMigrationNumber(event.previousMigrationNumber)} → 0000.`,
        );
        return;
      case "migrationLabelReconciled":
        logger.info(
          event.previousMigrationNumber === undefined
            ? `Migration label for namespace ${event.namespace} reconciled to ${formatMigrationNumber(event.migrationNumber)}.`
            : `Migration label for namespace ${event.namespace} reconciled: ${describeMigrationCheckpoint(event.previousMigrationNumber)} → ${formatMigrationNumber(event.migrationNumber)}.`,
        );
        return;
      case "dataMigrationsStarted":
        logger.info(`Executing ${event.count} data migration(s)...`);
        logger.newline();
        return;
      case "migrationMachineUserSelected":
        logger.info(
          `Using machine user: ${styles.bold(event.machineUser)} of auth '${event.authNamespace}' for namespace '${event.namespace}'`,
        );
        return;
      case "migrationStarted":
        sp = spinner().start(`Executing migration ${labelOf(event)}...`);
        return;
      case "migrationRunUpdated":
        if (sp) sp.text = runText(event);
        return;
      case "migrationScriptStarted":
        aside(() =>
          logger.info(
            `Migration ${labelOf(event)} started running after waiting ${formatDuration(event.waitedMs)} for its job to start.`,
            { mode: "stream" },
          ),
        );
        return;
      case "migrationRunStatusUnknown":
        debug(`Migration ${labelOf(event)}: could not tell whether its script is running.`);
        return;
      case "migrationRunStatusChanged": {
        const jobs = event.jobs.map((job) => `${job.name}=${job.status}`);
        debug(
          `Migration ${labelOf(event)}: workflow execution ${event.executionStatus}, ${jobs.length > 0 ? `jobs ${jobs.join(", ")}` : "no jobs yet"}.`,
        );
        return;
      }
      case "migrationRunStartUnobserved":
        debug(
          `Could not observe when migration ${labelOf(event)} started running, so its run is not split into waiting and running.`,
        );
        return;
      case "migrationNotice":
        aside(() => {
          logger[event.level](event.message);
          if (event.suggestion) logger.log(event.suggestion);
        });
        return;
      case "migrationRunEnded":
        sp?.stop();
        return;
      case "migrationSucceeded":
        settle().succeed(succeededText(event));
        if (event.logs.trim()) {
          logger.log(
            `${event.reusedEarlierRun ? "Logs from the earlier run" : "Logs"}:\n${event.logs}`,
          );
        }
        return;
      case "migrationFailed":
        settle().fail(
          event.startRefused
            ? `Migration ${labelOf(event)} did not start`
            : `Migration ${labelOf(event)} failed`,
        );
        if (event.logs) logger.error(`Logs:\n${event.logs}`);
        return;
      case "migrationOutcomeUnknown":
        settle().fail(`Could not confirm the outcome of migration ${labelOf(event)}`);
        return;
      case "dataMigrationsCompleted":
        logger.newline();
        logger.success(`All data migrations completed successfully.`);
        return;
      case "localDefinitionsApplied":
        logger.info(
          `Applied local definitions that migration ${labelOf(event)} does not include, after the pending migrations: ${event.tableNames.join(", ")}.`,
        );
        return;
      case "maintenanceModeEnded":
        logger.info(formatMaintenanceSummary(event.report));
        return;
    }
  };
}
