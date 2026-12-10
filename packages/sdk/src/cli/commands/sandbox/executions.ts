import { Code, ConnectError } from "@connectrpc/connect";
import { arg } from "@politty/zod";
import { z } from "zod";
import { type Order, pagedLogArgs, toPageDirection, workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { CLIError } from "#/cli/errors/errors";
import { fetchPaged } from "#/cli/platform/client";
import { fetchWithinLimit, reportTruncation } from "#/cli/platform/limit";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { logBetaWarning } from "#/cli/ui/beta";
import { logger } from "#/cli/ui/logger";
import { omitUndefined } from "#/utils/omit-undefined";
import { sandboxRefArgs } from "./get";
import {
  parseSandboxExecutionStatus,
  resolveSandbox,
  SANDBOX_EXECUTION_STATUS_NAMES,
  statusFilter,
} from "./resolve";
import { type SandboxExecutionInfo, toSandboxExecutionInfo } from "./transform";

export interface ListSandboxExecutionsOptions {
  /** Sandbox ID, or the name of a sandbox that is not destroyed. */
  sandbox: string;
  workspaceId?: string | undefined;
  profile?: string | undefined;
  /** Only executions in this status. */
  status?: string | undefined;
  order?: Order | undefined;
  limit?: number | undefined;
}

export interface GetSandboxExecutionOptions {
  /** Sandbox ID, or the name of a sandbox that is not destroyed. */
  sandbox: string;
  executionId: string;
  workspaceId?: string | undefined;
  profile?: string | undefined;
}

/**
 * List the command executions of a sandbox.
 *
 * **Beta:** This API may change in future releases.
 * @param options - Execution listing options
 * @returns List of executions
 */
export async function listSandboxExecutions(
  options: ListSandboxExecutionsOptions,
): Promise<SandboxExecutionInfo[]> {
  const { client, workspaceId } = await loadOperatorWorkspaceContext({
    profile: options.profile,
    workspaceId: options.workspaceId,
  });
  const sandbox = await resolveSandbox(client, workspaceId, options.sandbox);
  const filter = options.status
    ? statusFilter(parseSandboxExecutionStatus(options.status))
    : undefined;
  const pageDirection = toPageDirection(options.order ?? "desc");
  const executions = await fetchPaged(
    async (pageToken, pageSize) => {
      const { executions, nextPageToken } = await client.listSandboxExecutions(
        omitUndefined({
          workspaceId,
          sandboxId: sandbox.id,
          pageToken,
          pageSize,
          pageDirection,
          filter,
        }),
      );
      return [executions, nextPageToken];
    },
    { limit: options.limit },
  );
  return executions.map(toSandboxExecutionInfo);
}

/**
 * Get one command execution of a sandbox.
 *
 * **Beta:** This API may change in future releases.
 * @param options - Execution lookup options
 * @returns Execution information
 */
export async function getSandboxExecution(
  options: GetSandboxExecutionOptions,
): Promise<SandboxExecutionInfo> {
  const { client, workspaceId } = await loadOperatorWorkspaceContext({
    profile: options.profile,
    workspaceId: options.workspaceId,
  });
  const sandbox = await resolveSandbox(client, workspaceId, options.sandbox);
  const notFound = (cause?: unknown) =>
    CLIError({
      code: "SANDBOX_EXECUTION_NOT_FOUND",
      message: `Execution '${options.executionId}' not found in sandbox '${options.sandbox}'.`,
      ...(cause === undefined ? {} : { cause }),
    });
  try {
    const { execution } = await client.getSandboxExecution({
      workspaceId,
      executionId: options.executionId,
    });
    if (!execution || execution.sandboxId !== sandbox.id) throw notFound();
    return toSandboxExecutionInfo(execution);
  } catch (error) {
    if (error instanceof ConnectError && error.code === Code.NotFound) throw notFound(error);
    throw error;
  }
}

export const executionsCommand = defineAppCommand({
  name: "executions",
  description: "List the command executions of a sandbox, or get one (beta).",
  examples: [
    { cmd: "chat-123", desc: "List the executions of a sandbox (default: 50)" },
    { cmd: "chat-123 -s FAILED", desc: "Filter by status" },
    { cmd: "chat-123 <execution-id>", desc: "Get one execution" },
  ],
  args: z.strictObject({
    ...workspaceArgs,
    ...sandboxRefArgs,
    "execution-id": arg(z.string().optional(), {
      positional: true,
      description: "Execution ID (if provided, shows details)",
    }),
    status: arg(z.string().optional(), {
      alias: "s",
      description: `Filter by status (${SANDBOX_EXECUTION_STATUS_NAMES.join(", ")}) (list mode only)`,
    }),
    ...pagedLogArgs,
  }),
  run: async (args) => {
    logBetaWarning("sandbox");
    if (args.executionId) {
      const execution = await getSandboxExecution({
        sandbox: args.sandbox,
        executionId: args.executionId,
        workspaceId: args["workspace-id"],
        profile: args.profile,
      });
      logger.out(execution);
      return;
    }
    const listed = await fetchWithinLimit(args.limit, (limit) =>
      listSandboxExecutions({
        sandbox: args.sandbox,
        workspaceId: args["workspace-id"],
        profile: args.profile,
        status: args.status,
        order: args.order,
        limit,
      }),
    );
    if (listed.items.length === 0) {
      logger.info("No executions found.");
      logger.out([]);
      return;
    }
    logger.out(listed.items);
    await reportTruncation(listed, args.limit);
  },
});
