import { z } from "zod";
import { orderArg, paginationArgs, toPageDirection, workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { parseOptions, signalOption, uuidOption } from "#/cli/args/parse-options";
import { type CallScope, withCallSignal } from "#/cli/platform/call-signal";
import { fetchPaged } from "#/cli/platform/client";
import { cliDeps, type CliDeps, defaultCliDeps } from "#/cli/platform/deps";
import { fetchWithinLimit, reportTruncation } from "#/cli/platform/limit";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";
import { omitUndefined } from "#/utils/omit-undefined";
import { appInfo, type AppInfo } from "./transform";

// strip unknown keys
const listAppsOptionsSchema = z.object({
  workspaceId: uuidOption("workspaceId", "workspace-id").optional(),
  profile: z.string().optional(),
  order: orderArg.optional(),
  limit: z.coerce.number().int().nonnegative().optional(),
  /** Stops the call, rejecting with the signal's reason. */
  signal: signalOption(),
});

export type ListAppsOptions = z.input<typeof listAppsOptionsSchema>;

async function loadOptions(deps: CliDeps, options: ListAppsOptions, call: CallScope) {
  const validated = parseOptions(listAppsOptionsSchema, options);

  const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
    profile: validated.profile,
    workspaceId: validated.workspaceId,
    call,
  });

  return {
    client,
    workspaceId,
    order: validated.order,
    limit: validated.limit,
  };
}

/**
 * List applications in a workspace with an optional order and limit.
 * @param options - Application listing options
 * @returns List of applications
 */
export async function listApps(options: ListAppsOptions): Promise<AppInfo[]> {
  return await listAppsWith(defaultCliDeps, options);
}

async function listAppsWith(deps: CliDeps, options: ListAppsOptions): Promise<AppInfo[]> {
  return await withCallSignal(options.signal, async (call) => {
    const { client, workspaceId, order, limit } = await loadOptions(deps, options, call);

    const pageDirection = toPageDirection(order);
    const applications = await fetchPaged(
      async (pageToken, pageSize) => {
        const { applications, nextPageToken } = await client.listApplications(
          omitUndefined({
            workspaceId,
            pageToken,
            pageSize,
            pageDirection,
          }),
        );
        return [applications, nextPageToken];
      },
      { limit },
    );

    return applications.map(appInfo);
  });
}

export const listCommand = defineAppCommand({
  name: "list",
  description: "List applications in a workspace",
  args: z.strictObject({
    ...workspaceArgs,
    ...paginationArgs(),
  }),
  run: async (args) => {
    const deps = cliDeps(args);
    const listed = await fetchWithinLimit(args.limit, (limit) =>
      listAppsWith(deps, {
        workspaceId: args["workspace-id"],
        profile: args.profile,
        order: args.order,
        limit,
      }),
    );
    logger.out(listed.items, { display: { updatedAt: null } });
    await reportTruncation(listed, args.limit);
  },
});
