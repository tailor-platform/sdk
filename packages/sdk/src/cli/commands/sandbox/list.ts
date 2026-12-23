import { arg } from "@politty/zod";
import { z } from "zod";
import { type Order, paginationArgs, toPageDirection, workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { withCallSignal } from "#/cli/platform/call-signal";
import { fetchPaged } from "#/cli/platform/client";
import { cliDeps, type CliDeps, defaultCliDeps } from "#/cli/platform/deps";
import { fetchWithinLimit, reportTruncation } from "#/cli/platform/limit";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { logBetaWarning } from "#/cli/ui/beta";
import { logger } from "#/cli/ui/logger";
import { omitUndefined } from "#/utils/omit-undefined";
import {
  liveSandboxFilter,
  parseSandboxStatus,
  SANDBOX_STATUS_NAMES,
  statusFilter,
} from "./resolve";
import { type SandboxInfo, toSandboxInfo } from "./transform";
import type { Filter } from "@tailor-platform/tailor-proto/resource_pb";

export interface ListSandboxesOptions {
  workspaceId?: string | undefined;
  profile?: string | undefined;
  /** Only sandboxes in this status. */
  status?: string | undefined;
  /** Include destroyed sandboxes. Ignored when status is set. */
  all?: boolean | undefined;
  order?: Order | undefined;
  limit?: number | undefined;
  /** Stops the call, rejecting with the signal's reason. */
  signal?: AbortSignal | undefined;
}

/**
 * List the sandboxes of a workspace. Destroyed sandboxes are left out unless `all` or a `status` asks for them.
 *
 * **Beta:** This API may change in future releases.
 * @param options - Sandbox listing options
 * @returns List of sandboxes
 */
export async function listSandboxes(options?: ListSandboxesOptions): Promise<SandboxInfo[]> {
  return listSandboxesWith(defaultCliDeps, options);
}

/**
 * {@link listSandboxes} with the given Platform access.
 * @param deps - Platform access
 * @param options - Sandbox listing options
 * @returns List of sandboxes
 */
export async function listSandboxesWith(
  deps: CliDeps,
  options?: ListSandboxesOptions,
): Promise<SandboxInfo[]> {
  // Parsed before any call, so an invalid status, an empty one included, is reported first.
  const status = options?.status === undefined ? undefined : parseSandboxStatus(options.status);
  return await withCallSignal(options?.signal, async (call) => {
    const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
      profile: options?.profile,
      workspaceId: options?.workspaceId,
      call,
    });

    let filter: Filter | undefined;
    if (status !== undefined) {
      filter = statusFilter(status);
    } else if (!options?.all) {
      filter = liveSandboxFilter();
    }
    const pageDirection = toPageDirection(options?.order);
    const sandboxes = await fetchPaged(
      async (pageToken, pageSize) => {
        const { sandboxes, nextPageToken } = await client.listSandboxes(
          omitUndefined({ workspaceId, pageToken, pageSize, pageDirection, filter }),
        );
        return [sandboxes, nextPageToken];
      },
      { limit: options?.limit },
    );
    return sandboxes.map(toSandboxInfo);
  });
}

export const listCommand = defineAppCommand({
  name: "list",
  description:
    "List the sandboxes of the workspace (beta). Destroyed ones are listed only with --all or --status.",
  args: z.strictObject({
    ...workspaceArgs,
    status: arg(z.string().optional(), {
      alias: "s",
      description: `Filter by status (${SANDBOX_STATUS_NAMES.join(", ")})`,
    }),
    all: arg(z.boolean().default(false), {
      description: "Include destroyed sandboxes",
    }),
    ...paginationArgs(),
  }),
  run: async (args) => {
    logBetaWarning("sandbox");
    const deps = cliDeps(args);
    const listed = await fetchWithinLimit(args.limit, (limit) =>
      listSandboxesWith(deps, {
        workspaceId: args["workspace-id"],
        profile: args.profile,
        status: args.status,
        all: args.all,
        order: args.order,
        limit,
      }),
    );
    if (listed.items.length === 0) {
      logger.info("No sandboxes found.");
      logger.out([]);
      return;
    }
    logger.out(listed.items, { display: { failureMessage: null } });
    await reportTruncation(listed, args.limit);
  },
});
