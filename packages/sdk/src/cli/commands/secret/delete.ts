import { Code, ConnectError } from "@connectrpc/connect";
import { z } from "zod";
import {
  confirmationArgs,
  SKIP_CONFIRMATION_SUGGESTION,
  deployLockArgs,
  workspaceArgs,
} from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { assertWritable } from "#/cli/args/readonly-guard";
import { CLIError } from "#/cli/errors/errors";
import { untilInterrupted, withCommandDeployLock } from "#/cli/platform/deploy-lock-command";
import { cliDeps } from "#/cli/platform/deps";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";
import { printMutationResult } from "#/cli/ui/mutation-result";
import { prompt } from "#/cli/ui/prompt";
import { secretIdentifyArgs } from "./args";
import { checkVaultManaged, releaseVaultOwnership } from "./check-vault-managed";

export const deleteSecretCommand = defineAppCommand({
  name: "delete",
  description: "Delete a secret in a vault.",
  args: z.strictObject({
    ...workspaceArgs,
    ...secretIdentifyArgs,
    ...confirmationArgs,
    ...deployLockArgs,
  }),
  gracefulShutdown: true,
  run: (args) =>
    untilInterrupted(args, async () => {
      await assertWritable({ profile: args.profile });
      const { client, workspaceId } = await loadOperatorWorkspaceContext(cliDeps(args), {
        profile: args.profile,
        workspaceId: args["workspace-id"],
      });

      await withCommandDeployLock(args, { workspaceId, operation: "secret delete" }, async () => {
        // No additional confirmation for managed vaults — the name-typing confirmation below is a stronger guard.
        const managed = await checkVaultManaged({
          client,
          workspaceId,
          vaultName: args["vault-name"],
        });

        if (!args.yes) {
          const confirmation = await prompt.text({
            message: `Enter the secret name to confirm deletion ("${args.name}"):`,
            suggestion: SKIP_CONFIRMATION_SUGGESTION,
          });

          if (confirmation !== args.name) {
            throw CLIError({
              code: "SECRET_DELETION_CANCELLED",
              message: "Secret deletion cancelled: the entered name did not match.",
              suggestion:
                "Run the command again and enter the name exactly as shown, or pass --yes to skip the confirmation.",
            });
          }
        }

        try {
          await client.deleteSecretManagerSecret({
            workspaceId,
            secretmanagerVaultName: args["vault-name"],
            secretmanagerSecretName: args.name,
          });
        } catch (error) {
          if (error instanceof ConnectError && error.code === Code.NotFound) {
            throw CLIError({
              code: "SECRET_NOT_FOUND",
              message: `Secret "${args.name}" not found in vault "${args["vault-name"]}".`,
              cause: error,
            });
          }
          throw error;
        }

        if (managed.isManaged) {
          await releaseVaultOwnership({ client, ...managed });
        }

        logger.success(`Secret: ${args.name} deleted from vault: ${args["vault-name"]}`);
        printMutationResult({
          changed: true,
          workspaceId,
          vaultName: args["vault-name"],
          name: args.name,
          vaultOwnershipReleased: managed.isManaged,
        });
      });
    }),
});
