import { arg } from "@politty/zod";
import { z } from "zod";
import { orderArg, organizationArgs, paginationArgs, toPageDirection } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { parseOptions } from "#/cli/args/parse-options";
import { fetchPaged } from "#/cli/platform/client";
import { loadAccessToken } from "#/cli/platform/context";
import { cliDeps, type CliDeps, defaultCliDeps } from "#/cli/platform/deps";
import { fetchWithinLimit, reportTruncation } from "#/cli/platform/limit";
import { logger } from "#/cli/ui/logger";
import { omitUndefined } from "#/utils/omit-undefined";
import { folderListInfo, type FolderListInfo } from "../transform";

// strip unknown keys
const listFoldersOptionsSchema = z.object({
  organizationId: z.uuid({ message: "organization-id must be a valid UUID" }),
  parentFolderId: z.string().optional(),
  order: orderArg.optional(),
  limit: z.number().int().nonnegative().optional(),
});

export type ListFoldersOptions = z.input<typeof listFoldersOptionsSchema>;

/**
 * List folders in an organization.
 * @param options - Folder listing options
 * @returns List of folders
 */
export async function listFolders(options: ListFoldersOptions): Promise<FolderListInfo[]> {
  return await listFoldersWith(defaultCliDeps, options);
}

async function listFoldersWith(
  deps: CliDeps,
  options: ListFoldersOptions,
): Promise<FolderListInfo[]> {
  const validated = parseOptions(listFoldersOptionsSchema, options);

  const { organizationId, parentFolderId, order, limit } = validated;

  const accessToken = await loadAccessToken();
  const client = await deps.initOperatorClient(accessToken);

  const pageDirection = toPageDirection(order);
  const folders = await fetchPaged(
    async (pageToken, pageSize) => {
      const response = await client.listOrganizationFolders(
        omitUndefined({
          organizationId,
          ...(parentFolderId ? { parentFolderId } : {}),
          pageToken,
          pageSize,
          pageDirection,
        }),
      );
      return [response.folders, response.nextPageToken];
    },
    { limit },
  );

  return folders.map(folderListInfo);
}

export const listCommand = defineAppCommand({
  name: "list",
  description: "List folders in an organization.",
  args: z.strictObject({
    ...organizationArgs,
    "parent-folder-id": arg(z.string().optional(), {
      description: "Parent folder ID to list children of",
    }),
    ...paginationArgs(),
  }),
  run: async (args) => {
    const deps = cliDeps(args);
    const listed = await fetchWithinLimit(args.limit, (limit) =>
      listFoldersWith(deps, {
        organizationId: args["organization-id"],
        parentFolderId: args["parent-folder-id"],
        order: args.order,
        limit,
      }),
    );
    const folders = listed.items;
    logger.out(folders, { display: { updatedAt: null } });
    await reportTruncation(listed, args.limit);
  },
});
