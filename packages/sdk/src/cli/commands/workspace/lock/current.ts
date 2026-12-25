import { Code, ConnectError } from "@connectrpc/connect";
import { CLIError } from "#/cli/errors/errors";
import { deployLockHolder } from "#/cli/platform/deploy-lock";
import type { DeployLockHolder } from "#/cli/errors/warnings";
import type { OperatorClient } from "#/cli/platform/client";

/**
 * Read who holds a workspace's deploy lock.
 * @param client - Operator client
 * @param workspaceId - The workspace
 * @returns The holder, or undefined while nobody holds the lock
 */
export async function currentLockHolder(
  client: OperatorClient,
  workspaceId: string,
): Promise<DeployLockHolder | undefined> {
  try {
    const { lock } = await client.getDeployLock({ workspaceId });
    return lock && deployLockHolder(lock);
  } catch (error) {
    if (!(error instanceof ConnectError) || error.code !== Code.NotFound) throw error;
    throw CLIError({
      code: "WORKSPACE_NOT_FOUND",
      message: `Workspace "${workspaceId}" not found.`,
      context: { workspaceId },
      cause: error,
    });
  }
}
