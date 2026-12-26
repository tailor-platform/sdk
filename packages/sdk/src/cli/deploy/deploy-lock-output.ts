import { printDeployLockHolder } from "#/cli/platform/deploy-lock-command";
import { formatMigrationNumber } from "#/cli/tailordb/migrate/snapshot";
import { logger } from "#/cli/ui/logger";
import type { DeployLockProgressEvent } from "./progress-events";

/**
 * Print what a command that takes the deploy lock waits for.
 * @param event - What it waits for
 */
export function printDeployLockWait(event: DeployLockProgressEvent): void {
  if (event.type === "waitingForDeployLock") {
    printDeployLockHolder(event.workspaceId, event.holder);
    return;
  }
  const { namespace, migrationNumber, executionId } = event;
  logger.info(
    `Migration ${namespace}/${formatMigrationNumber(migrationNumber)} has an execution that is still running (${executionId}). Waiting for it.`,
  );
}
