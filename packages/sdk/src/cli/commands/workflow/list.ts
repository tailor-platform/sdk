import { z } from "zod";
import { type Order, paginationArgs, toPageDirection, workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { withCallSignal } from "#/cli/platform/call-signal";
import { fetchPaged } from "#/cli/platform/client";
import { cliDeps, type CliDeps, defaultCliDeps } from "#/cli/platform/deps";
import { fetchWithinLimit, reportTruncation } from "#/cli/platform/limit";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";
import { type WorkflowListInfo, toWorkflowListInfo } from "#/cli/workflow/transform";
import { omitUndefined } from "#/utils/omit-undefined";

export interface ListWorkflowsOptions {
  workspaceId?: string | undefined;
  profile?: string | undefined;
  order?: Order | undefined;
  limit?: number | undefined;
  /** Stops the call, rejecting with the signal's reason. */
  signal?: AbortSignal | undefined;
}

/**
 * List workflows in the workspace and return CLI-friendly info.
 * @param options - Workflow listing options
 * @returns List of workflows
 */
export async function listWorkflows(options?: ListWorkflowsOptions): Promise<WorkflowListInfo[]> {
  return await listWorkflowsWith(defaultCliDeps, options);
}

async function listWorkflowsWith(
  deps: CliDeps,
  options?: ListWorkflowsOptions,
): Promise<WorkflowListInfo[]> {
  return await withCallSignal(options?.signal, async (call) => {
    const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
      profile: options?.profile,
      workspaceId: options?.workspaceId,
      call,
    });

    const pageDirection = toPageDirection(options?.order);
    const workflows = await fetchPaged(
      async (pageToken, pageSize) => {
        const { workflows, nextPageToken } = await client.listWorkflows(
          omitUndefined({
            workspaceId,
            pageToken,
            pageSize,
            pageDirection,
          }),
        );
        return [workflows, nextPageToken];
      },
      { limit: options?.limit },
    );

    return workflows.map(toWorkflowListInfo);
  });
}

export const listCommand = defineAppCommand({
  name: "list",
  description: "List all workflows in the workspace.",
  args: z.strictObject({
    ...workspaceArgs,
    ...paginationArgs(),
  }),
  run: async (args) => {
    const deps = cliDeps(args);
    const listed = await fetchWithinLimit(args.limit, (limit) =>
      listWorkflowsWith(deps, {
        workspaceId: args["workspace-id"],
        profile: args.profile,
        order: args.order,
        limit,
      }),
    );
    const workflows = listed.items;

    if (workflows.length === 0) {
      logger.info("No workflows found.");
    }
    logger.out(workflows);
    await reportTruncation(listed, args.limit);
  },
});
