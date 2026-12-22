import { arg } from "@politty/zod";
import { z } from "zod";
import { orderArg, organizationArgs, paginationArgs, toPageDirection } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { parseOptions, signalOption, uuidOption } from "#/cli/args/parse-options";
import { withCallSignal } from "#/cli/platform/call-signal";
import { fetchPaged } from "#/cli/platform/client";
import { cliDeps, type CliDeps, defaultCliDeps } from "#/cli/platform/deps";
import { fetchWithinLimit, reportTruncation } from "#/cli/platform/limit";
import { loadOperatorClient } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";
import { omitUndefined } from "#/utils/omit-undefined";
import { folderListInfo, type FolderListInfo } from "../transform";

// strip unknown keys
const listFoldersOptionsSchema = z.object({
  organizationId: uuidOption("organizationId", "organization-id"),
  parentFolderId: z.string().optional(),
  order: orderArg.optional(),
  limit: z.number().int().nonnegative().optional(),
  /** Stops the call, rejecting with the signal's reason. */
  signal: signalOption(),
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

  return await withCallSignal(validated.signal, async (call) => {
    const client = await loadOperatorClient(deps, { call });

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
  });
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
