import { z } from "zod";
import {
  type Order,
  paginationArgs,
  recoveryContextArgs,
  toPageDirection,
  workspaceArgs,
} from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { formatCommandHint } from "#/cli/errors/errors";
import { withCallSignal } from "#/cli/platform/call-signal";
import { fetchPaged } from "#/cli/platform/client";
import { cliDeps, type CliDeps, defaultCliDeps } from "#/cli/platform/deps";
import { fetchWithinLimit, reportTruncation } from "#/cli/platform/limit";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { logger, styles } from "#/cli/ui/logger";
import { omitUndefined } from "#/utils/omit-undefined";
import { type ExecutorListInfo, toExecutorListInfo } from "./transform";

export interface ListExecutorsOptions {
  workspaceId?: string | undefined;
  profile?: string | undefined;
  order?: Order | undefined;
  limit?: number | undefined;
  /** Stops the call, rejecting with the signal's reason. */
  signal?: AbortSignal | undefined;
}

/**
 * List executors in the workspace and return CLI-friendly info.
 * @param options - Executor listing options
 * @returns List of executors
 */
export async function listExecutors(options?: ListExecutorsOptions): Promise<ExecutorListInfo[]> {
  return await listExecutorsWith(defaultCliDeps, options);
}

async function listExecutorsWith(
  deps: CliDeps,
  options?: ListExecutorsOptions,
): Promise<ExecutorListInfo[]> {
  return await withCallSignal(options?.signal, async (call) => {
    const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
      profile: options?.profile,
      workspaceId: options?.workspaceId,
      call,
    });

    const pageDirection = toPageDirection(options?.order);
    const executors = await fetchPaged(
      async (pageToken, pageSize) => {
        const { executors, nextPageToken } = await client.listExecutorExecutors(
          omitUndefined({
            workspaceId,
            pageToken,
            pageSize,
            pageDirection,
          }),
        );
        return [executors, nextPageToken];
      },
      { limit: options?.limit },
    );

    return executors.map((e) => toExecutorListInfo(e));
  });
}

export const listCommand = defineAppCommand({
  name: "list",
  description: "List all executors",
  args: z.strictObject({
    ...workspaceArgs,
    ...paginationArgs(),
  }),
  run: async (args) => {
    const jsonOutput = logger.jsonMode;
    const deps = cliDeps(args);
    const listed = await fetchWithinLimit(args.limit, (limit) =>
      listExecutorsWith(deps, {
        workspaceId: args["workspace-id"],
        profile: args.profile,
        order: args.order,
        limit,
      }),
    );
    const executors = listed.items;

    if (executors.length === 0) {
      logger.info("No executors found.");
      logger.out([]);
      return;
    }

    logger.out(executors, {
      display: {
        disabled: (v) => (v ? styles.warning("true") : styles.dim("false")),
      },
    });
    await reportTruncation(listed, args.limit);

    // Show hint if there are webhook executors (non-JSON mode only)
    if (!jsonOutput) {
      const hasWebhook = executors.some((e) => e.triggerType === "webhook");
      if (hasWebhook) {
        const listWebhooks = {
          command: "tailor",
          args: [
            "executor",
            "webhook",
            "list",
            ...recoveryContextArgs({ profile: args.profile, workspaceId: args["workspace-id"] }),
          ],
        };
        logger.info(`To see webhook URLs, run ${formatCommandHint(listWebhooks)}`);
      }
    }
  },
});
