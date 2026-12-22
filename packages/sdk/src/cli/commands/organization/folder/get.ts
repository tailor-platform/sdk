import { z } from "zod";
import { folderArgs, organizationArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { parseOptions, signalOption, uuidOption } from "#/cli/args/parse-options";
import { CLIError } from "#/cli/errors/errors";
import { withCallSignal } from "#/cli/platform/call-signal";
import { cliDeps, type CliDeps, defaultCliDeps } from "#/cli/platform/deps";
import { loadOperatorClient } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";
import { folderInfo, type FolderInfo } from "../transform";

// strip unknown keys
const getFolderOptionsSchema = z.object({
  organizationId: uuidOption("organizationId", "organization-id"),
  folderId: uuidOption("folderId", "folder-id"),
  /** Stops the call, rejecting with the signal's reason. */
  signal: signalOption(),
});

export type GetFolderOptions = z.input<typeof getFolderOptionsSchema>;

/**
 * Get detailed information about a folder.
 * @param options - Folder get options
 * @returns Folder details
 */
export async function getFolder(options: GetFolderOptions): Promise<FolderInfo> {
  return await getFolderWith(defaultCliDeps, options);
}

async function getFolderWith(deps: CliDeps, options: GetFolderOptions): Promise<FolderInfo> {
  const validated = parseOptions(getFolderOptionsSchema, options);

  return await withCallSignal(validated.signal, async (call) => {
    const client = await loadOperatorClient(deps, { call });

    const response = await client.getOrganizationFolder({
      organizationId: validated.organizationId,
      folderId: validated.folderId,
    });

    if (!response.folder) {
      throw CLIError({
        code: "FOLDER_NOT_FOUND",
        message: `Folder "${validated.folderId}" not found.`,
      });
    }

    return folderInfo(response.folder);
  });
}

export const getCommand = defineAppCommand({
  name: "get",
  description: "Show detailed information about a folder.",
  args: z.strictObject({
    ...organizationArgs,
    ...folderArgs,
  }),
  run: async (args) => {
    const folder = await getFolderWith(cliDeps(args), {
      organizationId: args["organization-id"],
      folderId: args["folder-id"],
    });

    logger.out(folder);
  },
});
