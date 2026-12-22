import { arg } from "@politty/zod";
import { z } from "zod";
import { folderArgs, organizationArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { parseOptions, signalOption, uuidOption } from "#/cli/args/parse-options";
import { assertWritable } from "#/cli/args/readonly-guard";
import { internalError } from "#/cli/errors/errors";
import { withCallSignal } from "#/cli/platform/call-signal";
import { cliDeps, type CliDeps, defaultCliDeps } from "#/cli/platform/deps";
import { loadOperatorClient } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";
import { folderInfo, type FolderInfo } from "../transform";

// strip unknown keys
const updateFolderOptionsSchema = z.object({
  organizationId: uuidOption("organizationId", "organization-id"),
  folderId: uuidOption("folderId", "folder-id"),
  name: z.string().min(1, "Name must not be empty"),
  /**
   * Stops the call before it renames the folder, rejecting with the signal's reason; once that
   * request is sent, the call finishes.
   */
  signal: signalOption(),
});

export type UpdateFolderOptions = z.input<typeof updateFolderOptionsSchema>;

/**
 * Update a folder's name.
 * @param options - Folder update options
 * @returns Updated folder details
 */
export async function updateFolder(options: UpdateFolderOptions): Promise<FolderInfo> {
  return await updateFolderWith(defaultCliDeps, options);
}

async function updateFolderWith(deps: CliDeps, options: UpdateFolderOptions): Promise<FolderInfo> {
  const validated = parseOptions(updateFolderOptionsSchema, options);

  return await withCallSignal(validated.signal, async (call) => {
    const client = await loadOperatorClient(deps, { call });

    const response = await client.updateOrganizationFolder({
      organizationId: validated.organizationId,
      folderId: validated.folderId,
      folderName: validated.name,
    });

    if (!response.folder) {
      throw internalError(`Failed to update folder "${validated.folderId}".`);
    }

    return folderInfo(response.folder);
  });
}

export const updateCommand = defineAppCommand({
  name: "update",
  description: "Update a folder's name.",
  args: z.strictObject({
    ...organizationArgs,
    ...folderArgs,
    name: arg(z.string(), {
      alias: "n",
      description: "New folder name",
    }),
  }),
  run: async (args) => {
    await assertWritable();
    const folder = await updateFolderWith(cliDeps(args), {
      organizationId: args["organization-id"],
      folderId: args["folder-id"],
      name: args.name,
    });

    if (!logger.jsonMode) {
      logger.success(`Folder "${folder.name}" updated successfully.`);
    }

    logger.out(folder);
  },
});
