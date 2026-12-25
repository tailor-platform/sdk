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
import { checkVaultManaged } from "../check-vault-managed";
import { nameArgs } from "./args";

export const deleteCommand = defineAppCommand({
  name: "delete",
  description: "Delete a Secret Manager vault.",
  args: z.strictObject({
    ...workspaceArgs,
    ...nameArgs,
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

      await withCommandDeployLock(
        args,
        { workspaceId, operation: "secret vault delete" },
        async () => {
          // No additional confirmation for managed vaults — the name-typing confirmation below is a stronger guard.
          const managed = await checkVaultManaged({ client, workspaceId, vaultName: args.name });

          if (!args.yes) {
            const confirmation = await prompt.text({
              message: `Enter the vault name to confirm deletion ("${args.name}"):`,
              suggestion: SKIP_CONFIRMATION_SUGGESTION,
            });
            if (confirmation !== args.name) {
              throw CLIError({
                code: "VAULT_DELETION_CANCELLED",
                message: "Vault deletion cancelled: the entered name did not match.",
                suggestion:
                  "Run the command again and enter the name exactly as shown, or pass --yes to skip the confirmation.",
              });
            }
          }

          try {
            await client.deleteSecretManagerVault({
              workspaceId,
              secretmanagerVaultName: args.name,
            });
          } catch (error) {
            if (error instanceof ConnectError && error.code === Code.NotFound) {
              throw CLIError({
                code: "VAULT_NOT_FOUND",
                message: `Vault "${args.name}" not found.`,
                cause: error,
              });
            }
            throw error;
          }

          if (managed.isManaged) {
            logger.info(
              "Remove this vault from defineSecretManager() in your config to prevent the next apply from re-creating it.",
            );
          }

          logger.success(`Vault: ${args.name} deleted`);
          printMutationResult({
            changed: true,
            workspaceId,
            name: args.name,
            managed: managed.isManaged,
          });
        },
      );
    }),
});
