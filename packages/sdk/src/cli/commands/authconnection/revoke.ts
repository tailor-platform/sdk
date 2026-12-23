import { Code, ConnectError } from "@connectrpc/connect";
import { z } from "zod";
import { confirmationArgs, SKIP_CONFIRMATION_SUGGESTION, workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { assertWritable } from "#/cli/args/readonly-guard";
import { CLIError } from "#/cli/errors/errors";
import { cliDeps } from "#/cli/platform/deps";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";
import { printMutationResult } from "#/cli/ui/mutation-result";
import { prompt } from "#/cli/ui/prompt";
import { connectionNameArgs } from "./args";

export const revokeAuthConnectionCommand = defineAppCommand({
  name: "revoke",
  description:
    "Revoke an auth connection's tokens (keeps the connection; use 'delete' to remove it).",
  notes:
    "Revoke invalidates the connection's active session and tokens but keeps the connection and its stored credentials, so it can be re-authorized later. Use `delete` to remove the connection entirely.",
  args: z.strictObject({
    ...workspaceArgs,
    ...connectionNameArgs,
    ...confirmationArgs,
  }),
  run: async (args) => {
    await assertWritable({ profile: args.profile });
    const { client, workspaceId } = await loadOperatorWorkspaceContext(cliDeps(args), {
      profile: args.profile,
      workspaceId: args["workspace-id"],
    });

    if (!args.yes) {
      const confirmation = await prompt.text({
        message: `Enter the connection name to confirm revocation ("${args.name}"):`,
        suggestion: SKIP_CONFIRMATION_SUGGESTION,
      });

      if (confirmation !== args.name) {
        throw CLIError({
          code: "AUTH_CONNECTION_REVOCATION_CANCELLED",
          message: "Auth connection revocation cancelled: the entered name did not match.",
          suggestion:
            "Run the command again and enter the name exactly as shown, or pass --yes to skip the confirmation.",
        });
      }
    }

    try {
      await client.revokeAuthConnection({
        workspaceId,
        connectionName: args.name,
      });
    } catch (error) {
      if (error instanceof ConnectError && error.code === Code.NotFound) {
        throw CLIError({
          code: "AUTH_CONNECTION_NOT_FOUND",
          message: `Auth connection "${args.name}" not found.`,
          cause: error,
        });
      }
      throw error;
    }

    logger.success(`Auth connection "${args.name}" revoked.`);
    printMutationResult({ changed: true, workspaceId, name: args.name });
  },
});
