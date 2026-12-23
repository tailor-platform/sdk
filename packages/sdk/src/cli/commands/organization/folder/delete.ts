import { Code, ConnectError } from "@connectrpc/connect";
import { z } from "zod";
import { confirmationArgs, folderArgs, organizationArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { parseOptions, signalOption, uuidOption } from "#/cli/args/parse-options";
import { assertWritable } from "#/cli/args/readonly-guard";
import { CLIError } from "#/cli/errors/errors";
import { withCallSignal } from "#/cli/platform/call-signal";
import { loadAccessToken } from "#/cli/platform/context";
import { cliDeps, type CliDeps, defaultCliDeps } from "#/cli/platform/deps";
import { loadOperatorClient } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";
import { printMutationResult } from "#/cli/ui/mutation-result";
import { prompt } from "#/cli/ui/prompt";
import type { OperatorClient } from "#/cli/platform/client";

// strip unknown keys
const deleteFolderOptionsSchema = z.object({
  organizationId: uuidOption("organizationId", "organization-id"),
  folderId: uuidOption("folderId", "folder-id"),
  /**
   * Stops the call before it deletes the folder, rejecting with the signal's reason; once that
   * request is sent, the call finishes.
   */
  signal: signalOption(),
});

export type DeleteFolderOptions = z.input<typeof deleteFolderOptionsSchema>;

/** The folder {@link deleteFolder} deleted. */
export type DeleteFolderResult = {
  changed: true;
  organizationId: string;
  folderId: string;
};

async function deleteLoadedFolder(
  client: OperatorClient,
  folder: Pick<DeleteFolderResult, "organizationId" | "folderId">,
): Promise<DeleteFolderResult> {
  await client.deleteOrganizationFolder({
    organizationId: folder.organizationId,
    folderId: folder.folderId,
  });
  return { changed: true, organizationId: folder.organizationId, folderId: folder.folderId };
}

/**
 * Delete a folder from an organization.
 * @param options - Folder deletion options
 * @returns The deleted folder
 */
export async function deleteFolder(options: DeleteFolderOptions): Promise<DeleteFolderResult> {
  return deleteFolderWith(defaultCliDeps, options);
}

/**
 * {@link deleteFolder} with the given Platform access.
 * @param deps - Platform access
 * @param options - Folder deletion options
 * @returns The deleted folder
 */
export async function deleteFolderWith(
  deps: CliDeps,
  options: DeleteFolderOptions,
): Promise<DeleteFolderResult> {
  const validated = parseOptions(deleteFolderOptionsSchema, options);

  return await withCallSignal(validated.signal, async (call) => {
    const client = await loadOperatorClient(deps, { call });

    return deleteLoadedFolder(client, validated);
  });
}

export const deleteCommand = defineAppCommand({
  name: "delete",
  description: "Delete a folder from an organization.",
  args: z.strictObject({
    ...organizationArgs,
    ...folderArgs,
    ...confirmationArgs,
  }),
  run: async (args) => {
    await assertWritable();
    const deps = cliDeps(args);
    const accessToken = await loadAccessToken();
    const client = await deps.initOperatorClient(accessToken);

    // Check if folder exists and get its name
    let response: Awaited<ReturnType<typeof client.getOrganizationFolder>>;
    try {
      response = await client.getOrganizationFolder({
        organizationId: args["organization-id"],
        folderId: args["folder-id"],
      });
    } catch (error) {
      if (error instanceof ConnectError && error.code === Code.NotFound) {
        throw CLIError({
          code: "FOLDER_NOT_FOUND",
          message: `Folder "${args["folder-id"]}" not found.`,
          cause: error,
        });
      }
      throw error;
    }
    if (!response.folder) {
      throw CLIError({
        code: "FOLDER_NOT_FOUND",
        message: `Folder "${args["folder-id"]}" not found.`,
      });
    }
    const folderName = response.folder.name;

    // Confirm deletion if not forced
    if (!args.yes) {
      const confirmed = await prompt.confirm({
        message: `Are you sure you want to delete folder "${folderName}"?`,
      });
      if (!confirmed) {
        throw CLIError({
          code: "FOLDER_DELETION_CANCELLED",
          message: "Folder deletion cancelled.",
        });
      }
    }

    const result = await deleteLoadedFolder(client, {
      organizationId: args["organization-id"],
      folderId: args["folder-id"],
    });

    logger.success(`Folder "${folderName}" deleted successfully.`);
    printMutationResult({ ...result, name: folderName });
  },
});
