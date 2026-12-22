import { arg } from "@politty/zod";
import { z } from "zod";
import { organizationArgs } from "#/cli/args/args";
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
const createFolderOptionsSchema = z.object({
  organizationId: uuidOption("organizationId", "organization-id"),
  parentFolderId: z.string().optional(),
  name: z.string().min(1, "Name must not be empty"),
  /**
   * Stops the call before it creates the folder, rejecting with the signal's reason; once that
   * request is sent, the call finishes.
   */
  signal: signalOption(),
});

export type CreateFolderOptions = z.input<typeof createFolderOptionsSchema>;

/**
 * Create a new folder in an organization.
 * @param options - Folder creation options
 * @returns Created folder details
 */
export async function createFolder(options: CreateFolderOptions): Promise<FolderInfo> {
  return await createFolderWith(defaultCliDeps, options);
}

async function createFolderWith(deps: CliDeps, options: CreateFolderOptions): Promise<FolderInfo> {
  const validated = parseOptions(createFolderOptionsSchema, options);

  return await withCallSignal(validated.signal, async (call) => {
    const client = await loadOperatorClient(deps, { call });

    const response = await client.createOrganizationFolder({
      organizationId: validated.organizationId,
      parentFolderId: validated.parentFolderId ?? "",
      folderName: validated.name,
    });

    if (!response.folder) {
      throw internalError("Failed to create folder.");
    }

    return folderInfo(response.folder);
  });
}

export const createCommand = defineAppCommand({
  name: "create",
  description: "Create a new folder in an organization.",
  args: z.strictObject({
    ...organizationArgs,
    "parent-folder-id": arg(z.string().optional(), {
      description: "Parent folder ID",
    }),
    name: arg(z.string(), {
      alias: "n",
      description: "Folder name",
    }),
  }),
  run: async (args) => {
    await assertWritable();
    const folder = await createFolderWith(cliDeps(args), {
      organizationId: args["organization-id"],
      parentFolderId: args["parent-folder-id"],
      name: args.name,
    });

    if (!logger.jsonMode) {
      logger.success(`Folder "${folder.name}" created successfully.`);
    }

    logger.out(folder);
  },
});
