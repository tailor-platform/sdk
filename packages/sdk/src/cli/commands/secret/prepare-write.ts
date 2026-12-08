import { CLIError } from "#/cli/errors/errors";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { prompt } from "#/cli/ui/prompt";
import { checkVaultManaged } from "./check-vault-managed";
import type { CliDeps } from "#/cli/platform/deps";

interface SecretWriteArgs {
  profile?: string | undefined;
  "workspace-id"?: string | undefined;
  "vault-name": string;
  yes: boolean;
}

/**
 * Resolve the workspace and confirm a write to a managed vault.
 * @param deps - Platform access
 * @param args - Workspace and confirmation options
 * @param operation - Secret command performing the write
 * @returns Workspace context for the confirmed write
 */
export async function prepareSecretWrite(
  deps: CliDeps,
  args: SecretWriteArgs,
  operation: "create" | "update",
) {
  const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
    profile: args.profile,
    workspaceId: args["workspace-id"],
  });
  const managed = await checkVaultManaged({ client, workspaceId, vaultName: args["vault-name"] });
  if (managed.isManaged && !args.yes) {
    const confirmed = await prompt.confirm({ message: "Do you want to proceed?", default: false });
    if (!confirmed) {
      const action = operation === "create" ? "creation" : "update";
      throw CLIError({
        code: operation === "create" ? "SECRET_CREATION_CANCELLED" : "SECRET_UPDATE_CANCELLED",
        message: `Secret ${action} cancelled. The vault is still managed by the config.`,
      });
    }
  }
  return { client, workspaceId, managed };
}
