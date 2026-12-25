import { Code, ConnectError } from "@connectrpc/connect";
import { z } from "zod";
import { confirmationArgs, deployLockArgs, workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { assertWritable } from "#/cli/args/readonly-guard";
import { CLIError } from "#/cli/errors/errors";
import { untilInterrupted } from "#/cli/platform/deploy-lock-command";
import { logger } from "#/cli/ui/logger";
import { printMutationResult } from "#/cli/ui/mutation-result";
import { secretValueArgs, secretValueNotes } from "./args";
import { releaseVaultOwnership } from "./check-vault-managed";
import { withSecretWrite } from "./prepare-write";
import { resolveSecretValue } from "./value";

export const createSecretCommand = defineAppCommand({
  name: "create",
  description: "Create a secret in a vault.",
  args: z.strictObject({
    ...workspaceArgs,
    ...secretValueArgs,
    ...confirmationArgs,
    ...deployLockArgs,
  }),
  notes: secretValueNotes("create"),
  gracefulShutdown: true,
  run: (args) =>
    untilInterrupted(args, async () => {
      const value = await resolveSecretValue(args, process.stdin, "secret create");
      logger.registerSecret(value);
      await assertWritable({ profile: args.profile });
      await withSecretWrite(args, "create", async ({ client, workspaceId, managed }) => {
        try {
          await client.createSecretManagerSecret({
            workspaceId,
            secretmanagerVaultName: args["vault-name"],
            secretmanagerSecretName: args.name,
            secretmanagerSecretValue: value,
          });
        } catch (error) {
          if (error instanceof ConnectError) {
            if (error.code === Code.NotFound) {
              throw CLIError({
                code: "VAULT_NOT_FOUND",
                message: `Vault "${args["vault-name"]}" not found.`,
                cause: error,
              });
            }
            if (error.code === Code.AlreadyExists) {
              throw CLIError({
                code: "SECRET_EXISTS",
                message: `Secret "${args.name}" already exists.`,
                cause: error,
              });
            }
          }
          throw error;
        }

        if (managed.isManaged) {
          await releaseVaultOwnership({ client, ...managed });
        }

        logger.success(`Secret: ${args.name} created in vault: ${args["vault-name"]}`);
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
