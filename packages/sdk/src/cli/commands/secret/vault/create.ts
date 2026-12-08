import { Code, ConnectError } from "@connectrpc/connect";
import { z } from "zod";
import { workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { assertWritable } from "#/cli/args/readonly-guard";
import { CLIError } from "#/cli/errors/errors";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";
import { printMutationResult } from "#/cli/ui/mutation-result";
import { nameArgs } from "./args";

export const createCommand = defineAppCommand({
  name: "create",
  description: "Create a new Secret Manager vault.",
  args: z.strictObject({
    ...workspaceArgs,
    ...nameArgs,
  }),
  run: async (args) => {
    await assertWritable({ profile: args.profile });
    const { client, workspaceId } = await loadOperatorWorkspaceContext({
      profile: args.profile,
      workspaceId: args["workspace-id"],
    });

    try {
      await client.createSecretManagerVault({
        workspaceId,
        secretmanagerVaultName: args.name,
      });
    } catch (error) {
      if (error instanceof ConnectError && error.code === Code.AlreadyExists) {
        throw CLIError({
          code: "VAULT_EXISTS",
          message: `Vault "${args.name}" already exists.`,
          cause: error,
        });
      }
      throw error;
    }

    logger.success(`Vault: ${args.name} created`);
    printMutationResult({ changed: true, workspaceId, name: args.name });
  },
});
