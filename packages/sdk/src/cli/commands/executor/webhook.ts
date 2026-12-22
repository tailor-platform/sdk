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

export interface WebhookExecutorInfo {
  name: string;
  webhookUrl: string;
  disabled: boolean;
}

export interface ListWebhookExecutorsOptions {
  workspaceId?: string | undefined;
  profile?: string | undefined;
  order?: Order | undefined;
  limit?: number | undefined;
  /** Stops the call, rejecting with the signal's reason. */
  signal?: AbortSignal | undefined;
}

/**
 * List executors with incoming webhook triggers and return CLI-friendly info.
 * @param options - Listing options
 * @returns List of webhook executors with URLs
 */
export async function listWebhookExecutors(
  options?: ListWebhookExecutorsOptions,
): Promise<WebhookExecutorInfo[]> {
  return await listWebhookExecutorsWith(defaultCliDeps, options);
}

async function listWebhookExecutorsWith(
  deps: CliDeps,
  options?: ListWebhookExecutorsOptions,
): Promise<WebhookExecutorInfo[]> {
  return await withCallSignal(options?.signal, async (call) => {
    const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
      profile: options?.profile,
      workspaceId: options?.workspaceId,
      call,
    });

    const pageDirection = toPageDirection(options?.order);
    const webhooks = await fetchPaged(
      async (pageToken, pageSize) => {
        const { webhooks, nextPageToken } = await client.listExecutorIncomingWebhooks(
          omitUndefined({
            workspaceId,
            pageToken,
            pageSize,
            pageDirection,
          }),
        );
        return [webhooks, nextPageToken];
      },
      { limit: options?.limit },
    );

    return webhooks.map((w) => ({
      name: w.executorName,
      webhookUrl: w.url,
      disabled: w.disabled,
    }));
  });
}

const listWebhookCommand = defineAppCommand({
  name: "list",
  description: "List executors with incoming webhook triggers",
  args: z.strictObject({
    ...workspaceArgs,
    ...paginationArgs(),
  }),
  run: async (args) => {
    const jsonOutput = logger.jsonMode;
    const deps = cliDeps(args);
    const listed = await fetchWithinLimit(args.limit, (limit) =>
      listWebhookExecutorsWith(deps, {
        workspaceId: args["workspace-id"],
        profile: args.profile,
        order: args.order,
        limit,
      }),
    );
    const executors = listed.items;

    if (executors.length === 0) {
      logger.info("No webhook executors found.");
      logger.out([]);
      return;
    }

    logger.out(executors, {
      display: {
        disabled: (v) => (v ? styles.warning("true") : styles.dim("false")),
      },
    });
    await reportTruncation(listed, args.limit);

    if (!jsonOutput) {
      const trigger = {
        command: "tailor",
        args: [
          "executor",
          "trigger",
          "<name>",
          "-d",
          '{"key":"value"}',
          ...recoveryContextArgs({ profile: args.profile, workspaceId: args["workspace-id"] }),
        ],
      };
      logger.info(`To test a webhook, run ${formatCommandHint(trigger)}`);
    }
  },
});

export const webhookCommand = defineAppCommand({
  name: "webhook",
  description: "Manage executor webhooks",
  subCommands: {
    list: listWebhookCommand,
  },
  defaultSubCommand: "list",
});
