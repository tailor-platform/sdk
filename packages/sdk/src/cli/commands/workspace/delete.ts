import { Code, ConnectError } from "@connectrpc/connect";
import { arg } from "@politty/zod";
import { z } from "zod";
import { confirmationArgs, SKIP_CONFIRMATION_SUGGESTION } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { parseOptions, signalOption, uuidOption } from "#/cli/args/parse-options";
import { assertWritable } from "#/cli/args/readonly-guard";
import { CLIError } from "#/cli/errors/errors";
import { type CallScope, withCallSignal } from "#/cli/platform/call-signal";
import { cliDeps, type CliDeps, defaultCliDeps } from "#/cli/platform/deps";
import { loadOperatorClient } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";
import { printMutationResult } from "#/cli/ui/mutation-result";
import { prompt } from "#/cli/ui/prompt";
import { resolveWorkspaceFolderName, workspaceDisplayName } from "#/cli/workspace/transform";
import { removeProfilesForWorkspaces } from "./profile-cleanup";
import type { OperatorClient } from "#/cli/platform/client";

// strip unknown keys
const deleteWorkspaceOptionsSchema = z.object({
  workspaceId: uuidOption("workspaceId", "workspace-id"),
  /**
   * Stops the call before it deletes the workspace, rejecting with the signal's reason; once that
   * request is sent, the call finishes.
   */
  signal: signalOption(),
});

export type DeleteWorkspaceOptions = z.input<typeof deleteWorkspaceOptionsSchema>;

/** The workspace {@link deleteWorkspace} deleted. */
export type DeleteWorkspaceResult = {
  changed: true;
  workspaceId: string;
};

async function loadOptions(deps: CliDeps, options: DeleteWorkspaceOptions, call?: CallScope) {
  // Validate options with zod schema
  const validated = parseOptions(deleteWorkspaceOptionsSchema, options);

  const client = await loadOperatorClient(deps, { call });

  return {
    client,
    workspaceId: validated.workspaceId,
  };
}

async function deleteLoadedWorkspace(
  client: OperatorClient,
  workspaceId: string,
): Promise<DeleteWorkspaceResult> {
  await client.deleteWorkspace({
    workspaceId,
  });
  return { changed: true, workspaceId };
}

/**
 * Delete a workspace by ID.
 * @param options - Workspace deletion options
 * @returns The deleted workspace
 */
export async function deleteWorkspace(
  options: DeleteWorkspaceOptions,
): Promise<DeleteWorkspaceResult> {
  return deleteWorkspaceWith(defaultCliDeps, options);
}

/**
 * {@link deleteWorkspace} with the given Platform access.
 * @param deps - Platform access
 * @param options - Workspace deletion options
 * @returns The deleted workspace
 */
export async function deleteWorkspaceWith(
  deps: CliDeps,
  options: DeleteWorkspaceOptions,
): Promise<DeleteWorkspaceResult> {
  return await withCallSignal(options.signal, async (call) => {
    // Load and validate options
    const { client, workspaceId } = await loadOptions(deps, options, call);

    return await deleteLoadedWorkspace(client, workspaceId);
  });
}

export const deleteCommand = defineAppCommand({
  name: "delete",
  description: "Delete a Tailor Platform workspace.",
  args: z.strictObject({
    "workspace-id": arg(z.string(), {
      alias: "w",
      description: "Workspace ID",
    }),
    ...confirmationArgs,
  }),
  run: async (args) => {
    await assertWritable();
    // Load and validate options
    const { client, workspaceId } = await loadOptions(cliDeps(args), {
      workspaceId: args["workspace-id"],
    });

    // Check if workspace exists
    let workspace;
    try {
      workspace = await client.getWorkspace({
        workspaceId,
      });
    } catch (error) {
      if (error instanceof ConnectError && error.code === Code.NotFound) {
        throw CLIError({
          code: "WORKSPACE_NOT_FOUND",
          message: `Workspace "${workspaceId}" not found.`,
          cause: error,
        });
      }
      throw error;
    }

    const workspaceResource = workspace.workspace;
    const workspaceName = workspaceResource?.name ?? workspaceId;
    const folderName = workspaceResource
      ? await resolveWorkspaceFolderName(client, workspaceResource)
      : "";
    const displayName = workspaceDisplayName({ name: workspaceName, folderName });

    // Confirm deletion if not forced
    if (!args.yes) {
      const confirmation = await prompt.text({
        message: `Enter the workspace name to confirm deletion (${displayName}):`,
        suggestion: SKIP_CONFIRMATION_SUGGESTION,
      });
      if (confirmation !== workspaceName && confirmation !== displayName) {
        throw CLIError({
          code: "WORKSPACE_DELETION_CANCELLED",
          message: "Workspace deletion cancelled: the entered name did not match.",
          suggestion:
            "Run the command again and enter the name exactly as shown, or pass --yes to skip the confirmation.",
        });
      }
    }

    // Delete workspace
    let result: DeleteWorkspaceResult;
    try {
      result = await deleteLoadedWorkspace(client, workspaceId);
    } catch (error) {
      // A failed call can still have removed the workspace server-side (a timeout after the
      // server committed), so the local profile is cleaned up before the error propagates.
      await removeProfilesForWorkspaces(new Set([workspaceId]));
      throw error;
    }

    const profilesToDelete = await removeProfilesForWorkspaces(new Set([workspaceId]));

    // Show success message
    if (profilesToDelete.length > 0) {
      logger.success(
        `Workspace "${displayName}" and ${profilesToDelete.length} associated profile(s) deleted successfully.`,
      );
    } else {
      logger.success(`Workspace "${displayName}" deleted successfully.`);
    }
    printMutationResult({
      ...result,
      name: workspaceResource?.name ?? null,
      removedProfiles: profilesToDelete,
    });
  },
});
