import { z } from "zod";
import { orderArg, paginationArgs, toPageDirection, workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { parseOptions } from "#/cli/args/parse-options";
import { fetchPaged } from "#/cli/platform/client";
import { cliDeps, type CliDeps, defaultCliDeps } from "#/cli/platform/deps";
import { fetchWithinLimit, reportTruncation } from "#/cli/platform/limit";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";
import { omitUndefined } from "#/utils/omit-undefined";
import { userInfo, type UserInfo } from "./transform";

// strip unknown keys
const listUsersOptionsSchema = z.object({
  workspaceId: z.uuid({ message: "workspace-id must be a valid UUID" }).optional(),
  profile: z.string().optional(),
  order: orderArg.optional(),
  limit: z.coerce.number().int().nonnegative().optional(),
});

export type ListUsersOptions = z.input<typeof listUsersOptionsSchema>;

async function loadOptions(deps: CliDeps, options: ListUsersOptions) {
  const validated = parseOptions(listUsersOptionsSchema, options);

  const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
    profile: validated.profile,
    workspaceId: validated.workspaceId,
  });

  return {
    client,
    workspaceId,
    order: validated.order,
    limit: validated.limit,
  };
}

/**
 * List users in a workspace with an optional order and limit.
 * @param options - User listing options
 * @returns List of workspace users
 */
export async function listUsers(options: ListUsersOptions): Promise<UserInfo[]> {
  return await listUsersWith(defaultCliDeps, options);
}

async function listUsersWith(deps: CliDeps, options: ListUsersOptions): Promise<UserInfo[]> {
  const { client, workspaceId, order, limit } = await loadOptions(deps, options);

  const pageDirection = toPageDirection(order);
  const users = await fetchPaged(
    async (pageToken, pageSize) => {
      const { workspacePlatformUsers, nextPageToken } = await client.listWorkspacePlatformUsers(
        omitUndefined({
          workspaceId,
          pageToken,
          pageSize,
          pageDirection,
        }),
      );
      return [workspacePlatformUsers, nextPageToken];
    },
    { limit },
  );

  return users.map(userInfo);
}

export const listCommand = defineAppCommand({
  name: "list",
  description: "List users in a workspace",
  args: z.strictObject({
    ...workspaceArgs,
    ...paginationArgs(),
  }),
  run: async (args) => {
    const deps = cliDeps(args);
    const listed = await fetchWithinLimit(args.limit, (limit) =>
      listUsersWith(deps, {
        workspaceId: args["workspace-id"],
        profile: args.profile,
        order: args.order,
        limit,
      }),
    );
    const users = listed.items;

    logger.out(users);
    await reportTruncation(listed, args.limit);
  },
});
