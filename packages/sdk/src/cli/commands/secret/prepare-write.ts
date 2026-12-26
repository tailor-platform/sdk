import { CLIError } from "#/cli/errors/errors";
import {
  type DeployLockCommandArgs,
  withCommandDeployLock,
} from "#/cli/platform/deploy-lock-command";
import { cliDeps } from "#/cli/platform/deps";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { prompt } from "#/cli/ui/prompt";
import { checkVaultManaged } from "./check-vault-managed";
import type { OperatorClient } from "#/cli/platform/client";

type SecretWriteArgs = DeployLockCommandArgs & {
  readonly "workspace-id"?: string | undefined;
  readonly "vault-name": string;
  readonly yes: boolean;
};

interface SecretWrite {
  client: OperatorClient;
  workspaceId: string;
  managed: Awaited<ReturnType<typeof checkVaultManaged>>;
}

/**
 * Resolve the workspace, take its deploy lock, and confirm a write to a managed vault, then write.
 * @param args - The command's args
 * @param operation - Secret command performing the write
 * @param write - The confirmed write
 */
export async function withSecretWrite(
  args: SecretWriteArgs,
  operation: "create" | "update",
  write: (context: SecretWrite) => Promise<void>,
): Promise<void> {
  const { client, workspaceId } = await loadOperatorWorkspaceContext(cliDeps(args), {
    profile: args.profile,
    workspaceId: args["workspace-id"],
  });
  await withCommandDeployLock(args, { workspaceId, operation: `secret ${operation}` }, async () => {
    const managed = await checkVaultManaged({
      client,
      workspaceId,
      vaultName: args["vault-name"],
    });
    if (managed.isManaged && !args.yes) {
      const confirmed = await prompt.confirm({
        message: "Do you want to proceed?",
        default: false,
      });
      if (!confirmed) {
        const action = operation === "create" ? "creation" : "update";
        throw CLIError({
          code: operation === "create" ? "SECRET_CREATION_CANCELLED" : "SECRET_UPDATE_CANCELLED",
          message: `Secret ${action} cancelled. The vault is still managed by the config.`,
        });
      }
    }
    await write({ client, workspaceId, managed });
  });
}
