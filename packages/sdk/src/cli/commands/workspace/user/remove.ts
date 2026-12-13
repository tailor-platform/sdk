import { arg } from "@politty/zod";
import { z } from "zod";
import { confirmationArgs, SKIP_CONFIRMATION_SUGGESTION, workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { parseOptions } from "#/cli/args/parse-options";
import { assertWritable } from "#/cli/args/readonly-guard";
import { CLIError } from "#/cli/errors/errors";
import { cliDeps, type CliDeps, defaultCliDeps } from "#/cli/platform/deps";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";
import { printMutationResult } from "#/cli/ui/mutation-result";
import { prompt } from "#/cli/ui/prompt";

// strip unknown keys
const removeUserOptionsSchema = z.object({
  workspaceId: z.uuid({ message: "workspace-id must be a valid UUID" }).optional(),
  profile: z.string().optional(),
  email: z.email({ message: "email must be a valid email address" }),
});

export type RemoveUserOptions = z.input<typeof removeUserOptionsSchema>;

/** The membership {@link removeUser} removed. */
export type RemoveUserResult = {
  changed: true;
  workspaceId: string;
  email: string;
};

async function loadOptions(deps: CliDeps, options: RemoveUserOptions) {
  const validated = parseOptions(removeUserOptionsSchema, options);

  const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
    profile: validated.profile,
    workspaceId: validated.workspaceId,
  });

  return {
    client,
    workspaceId,
    email: validated.email,
  };
}

/**
 * Remove a user from a workspace.
 * @param options - User remove options
 * @returns The workspace and user removed
 */
export async function removeUser(options: RemoveUserOptions): Promise<RemoveUserResult> {
  return removeUserWith(defaultCliDeps, options);
}

/**
 * {@link removeUser} with the given Platform access.
 * @param deps - Platform access
 * @param options - User remove options
 * @returns The workspace and user removed
 */
async function removeUserWith(
  deps: CliDeps,
  options: RemoveUserOptions,
): Promise<RemoveUserResult> {
  const { client, workspaceId, email } = await loadOptions(deps, options);

  await client.removeWorkspacePlatformUser({
    workspaceId,
    email,
  });
  return { changed: true, workspaceId, email };
}

export const removeCommand = defineAppCommand({
  name: "remove",
  description: "Remove a user from a workspace",
  args: z.strictObject({
    ...workspaceArgs,
    email: arg(z.email(), {
      description: "Email address of the user to remove",
    }),
    ...confirmationArgs,
  }),
  run: async (args) => {
    await assertWritable({ profile: args.profile });
    if (!args.yes) {
      const confirmation = await prompt.text({
        message: `Are you sure you want to remove user "${args.email}" from the workspace? (yes/no):`,
        suggestion: SKIP_CONFIRMATION_SUGGESTION,
      });
      if (confirmation !== "yes") {
        throw CLIError({
          code: "WORKSPACE_USER_REMOVAL_CANCELLED",
          message: "User removal cancelled.",
          suggestion:
            'Run the command again and type "yes" to confirm, or pass --yes to skip the confirmation.',
        });
      }
    }

    const result = await removeUserWith(cliDeps(args), {
      workspaceId: args["workspace-id"],
      profile: args.profile,
      email: args.email,
    });

    logger.success(`User "${args.email}" removed from workspace.`);
    printMutationResult(result);
  },
});
