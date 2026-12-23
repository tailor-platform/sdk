import { Code, ConnectError } from "@connectrpc/connect";
import { arg } from "@politty/zod";
import { z } from "zod";
import { type Order, pagedLogArgs, toPageDirection, workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { CLIError } from "#/cli/errors/errors";
import { withCallSignal } from "#/cli/platform/call-signal";
import { fetchPaged } from "#/cli/platform/client";
import { cliDeps, type CliDeps, defaultCliDeps } from "#/cli/platform/deps";
import { fetchWithinLimit, reportTruncation } from "#/cli/platform/limit";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { logBetaWarning } from "#/cli/ui/beta";
import { logger } from "#/cli/ui/logger";
import { omitUndefined } from "#/utils/omit-undefined";
import {
  parseSandboxExecutionStatus,
  resolveSandbox,
  SANDBOX_EXECUTION_STATUS_NAMES,
  type SandboxRef,
  statusFilter,
} from "./resolve";
import { type SandboxExecutionInfo, toSandboxExecutionInfo } from "./transform";

/** Options of {@link listSandboxExecutions}: the sandbox ID or name, and the listing. */
export type ListSandboxExecutionsOptions = SandboxRef & {
  workspaceId?: string | undefined;
  profile?: string | undefined;
  /** Only executions in this status. */
  status?: string | undefined;
  order?: Order | undefined;
  limit?: number | undefined;
  /** Stops the call, rejecting with the signal's reason. */
  signal?: AbortSignal | undefined;
};

export interface GetSandboxExecutionOptions {
  executionId: string;
  workspaceId?: string | undefined;
  profile?: string | undefined;
  /** Stops the call, rejecting with the signal's reason. */
  signal?: AbortSignal | undefined;
}

/**
 * List the command executions of a sandbox, newest first unless `order` says otherwise.
 *
 * **Beta:** This API may change in future releases.
 * @param options - Execution listing options
 * @returns List of executions
 */
export async function listSandboxExecutions(
  options: ListSandboxExecutionsOptions,
): Promise<SandboxExecutionInfo[]> {
  return listSandboxExecutionsWith(defaultCliDeps, options);
}

/**
 * {@link listSandboxExecutions} with the given Platform access.
 * @param deps - Platform access
 * @param options - Execution listing options
 * @returns List of executions
 */
export async function listSandboxExecutionsWith(
  deps: CliDeps,
  options: ListSandboxExecutionsOptions,
): Promise<SandboxExecutionInfo[]> {
  // Parsed before any call, so an invalid status, an empty one included, is reported before a
  // missing sandbox.
  const filter =
    options.status === undefined
      ? undefined
      : statusFilter(parseSandboxExecutionStatus(options.status));
  return await withCallSignal(options.signal, async (call) => {
    const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
      profile: options.profile,
      workspaceId: options.workspaceId,
      call,
    });
    const sandbox = await resolveSandbox(client, workspaceId, options);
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
  });
}

/**
 * Get one sandbox command execution by ID.
 *
 * **Beta:** This API may change in future releases.
 * @param options - Execution lookup options
 * @returns Execution information
 */
export async function getSandboxExecution(
  options: GetSandboxExecutionOptions,
): Promise<SandboxExecutionInfo> {
  return getSandboxExecutionWith(defaultCliDeps, options);
}

/**
 * {@link getSandboxExecution} with the given Platform access.
 * @param deps - Platform access
 * @param options - Execution lookup options
 * @returns Execution information
 */
export async function getSandboxExecutionWith(
  deps: CliDeps,
  options: GetSandboxExecutionOptions,
): Promise<SandboxExecutionInfo> {
  return await withCallSignal(options.signal, async (call) => {
    const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
      profile: options.profile,
      workspaceId: options.workspaceId,
      call,
    });
    const notFound = (cause?: unknown) =>
      CLIError({
        code: "SANDBOX_EXECUTION_NOT_FOUND",
        message: `Sandbox execution '${options.executionId}' not found.`,
        ...(cause === undefined ? {} : { cause }),
      });
    try {
      const { execution } = await client.getSandboxExecution({
        workspaceId,
        executionId: options.executionId,
      });
      if (!execution) throw notFound();
      return toSandboxExecutionInfo(execution);
    } catch (error) {
      if (error instanceof ConnectError && error.code === Code.NotFound) throw notFound(error);
      throw error;
    }
  });
}

export const executionsCommand = defineAppCommand({
  name: "executions",
  description: "List the command executions of a sandbox, or get one (beta).",
  examples: [
    { cmd: "--sandbox-name chat-123", desc: "List the executions of a sandbox (default: 50)" },
    { cmd: "--sandbox-id <sandbox-id> -s FAILED", desc: "Filter by status" },
    { cmd: "<execution-id>", desc: "Get one execution" },
  ],
  args: z
    .strictObject({
      ...workspaceArgs,
      "execution-id": arg(z.string().min(1).optional(), {
        positional: true,
        description: "Execution ID (if provided, shows details)",
      }),
      "sandbox-id": arg(z.string().min(1).optional(), {
        description: "Sandbox whose executions to list (list mode only)",
      }),
      "sandbox-name": arg(z.string().min(1).optional(), {
        description:
          "Name of a sandbox that is not destroyed, instead of --sandbox-id (list mode only)",
      }),
      status: arg(z.string().optional(), {
        alias: "s",
        description: `Filter by status (${SANDBOX_EXECUTION_STATUS_NAMES.join(", ")}) (list mode only)`,
      }),
      ...pagedLogArgs,
    })
    .superRefine((args, ctx) => {
      const given = [args["sandbox-id"], args["sandbox-name"]].filter((v) => v !== undefined);
      if (args["execution-id"] !== undefined) {
        if (given.length > 0) {
          ctx.addIssue({
            code: "custom",
            path: ["sandbox-id"],
            message:
              "--sandbox-id and --sandbox-name list executions; to show one execution, pass only its ID.",
          });
        }
      } else if (given.length !== 1) {
        ctx.addIssue({
          code: "custom",
          path: ["sandbox-id"],
          message: "To list executions, pass exactly one of --sandbox-id and --sandbox-name.",
        });
      }
    }),
  run: async (args) => {
    logBetaWarning("sandbox");
    const deps = cliDeps(args);
    const executionId = args["execution-id"];
    if (executionId !== undefined) {
      const execution = await getSandboxExecutionWith(deps, {
        executionId,
        workspaceId: args["workspace-id"],
        profile: args.profile,
      });
      logger.out(execution);
      return;
    }
    const ref: SandboxRef =
      args["sandbox-id"] === undefined
        ? { name: args["sandbox-name"] ?? "" }
        : { sandboxId: args["sandbox-id"] };
    const listed = await fetchWithinLimit(args.limit, (limit) =>
      listSandboxExecutionsWith(deps, {
        ...ref,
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
