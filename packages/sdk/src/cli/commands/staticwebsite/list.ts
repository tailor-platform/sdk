import { z } from "zod";
import { type Order, paginationArgs, toPageDirection, workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { fetchPaged } from "#/cli/platform/client";
import { cliDeps, type CliDeps } from "#/cli/platform/deps";
import { fetchWithinLimit, reportTruncation } from "#/cli/platform/limit";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";
import { omitUndefined } from "#/utils/omit-undefined";

export interface StaticWebsiteInfo {
  workspaceId: string;
  name: string;
  description: string;
  url: string;
  allowedIpAddresses: string[];
}

type StaticWebsiteListOptions = {
  workspaceId?: string | undefined;
  profile?: string | undefined;
  order?: Order | undefined;
  limit?: number | undefined;
};

/**
 * List static websites in the workspace.
 * @param deps - Platform access
 * @param options - Static website listing options
 * @returns List of static websites
 */
async function listStaticWebsites(
  deps: CliDeps,
  options?: StaticWebsiteListOptions,
): Promise<StaticWebsiteInfo[]> {
  const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
    profile: options?.profile,
    workspaceId: options?.workspaceId,
  });

  const pageDirection = toPageDirection(options?.order);
  const websites = await fetchPaged(
    async (pageToken, pageSize) => {
      const { staticwebsites, nextPageToken } = await client.listStaticWebsites(
        omitUndefined({
          workspaceId,
          pageToken,
          pageSize,
          pageDirection,
        }),
      );
      return [staticwebsites, nextPageToken];
    },
    { limit: options?.limit },
  );

  return websites.map((site) => ({
    workspaceId,
    name: site.name,
    description: site.description,
    url: site.url,
    allowedIpAddresses: site.allowedIpAddresses,
  }));
}

export const listCommand = defineAppCommand({
  name: "list",
  description: "List all static websites in a workspace.",
  args: z.strictObject({
    ...workspaceArgs,
    ...paginationArgs(),
  }),
  run: async (args) => {
    const deps = cliDeps(args);
    const listed = await fetchWithinLimit(args.limit, (limit) =>
      listStaticWebsites(deps, {
        workspaceId: args["workspace-id"],
        profile: args.profile,
        order: args.order,
        limit,
      }),
    );
    logger.out(listed.items, {
      display: {
        allowedIpAddresses: (value) => {
          const count = (value as string[]).length;
          if (count === 0) return "No allowed IP addresses";
          return count === 1 ? "1 IP address" : `${count} IP addresses`;
        },
      },
    });
    await reportTruncation(listed, args.limit);
  },
});
