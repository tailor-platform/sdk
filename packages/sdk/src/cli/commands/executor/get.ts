import { Code, ConnectError } from "@connectrpc/connect";
import { arg } from "@politty/zod";
import { z } from "zod";
import { workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { CLIError } from "#/cli/errors/errors";
import { withCallSignal } from "#/cli/platform/call-signal";
import { type initOperatorClient } from "#/cli/platform/client";
import { cliDeps, type CliDeps, defaultCliDeps } from "#/cli/platform/deps";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";
import { type ExecutorInfo, toExecutorInfo } from "./transform";

type ExecutorLike = {
  name: string;
};

const nameArgs = {
  name: arg(z.string(), {
    positional: true,
    description: "Executor name",
  }),
};

export type GetExecutorTypedOptions<E extends ExecutorLike = ExecutorLike> = {
  executor: E;
  workspaceId?: string | undefined;
  profile?: string | undefined;
  /** Stops the call, rejecting with the signal's reason. */
  signal?: AbortSignal | undefined;
};

/**
 * Resolve an executor by name.
 * @param client - Operator client
 * @param workspaceId - Workspace ID
 * @param name - Executor name
 * @returns Resolved executor
 */
async function resolveExecutor(
  client: Awaited<ReturnType<typeof initOperatorClient>>,
  workspaceId: string,
  name: string,
) {
  const { executor } = await client.getExecutorExecutor({
    workspaceId,
    name,
  });
  if (!executor) {
    throw CLIError({ code: "EXECUTOR_NOT_FOUND", message: `Executor '${name}' not found.` });
  }
  return executor;
}

/**
 * Get an executor by name and return CLI-friendly info.
 * @param options - Executor lookup options
 * @returns Executor information
 */
export async function getExecutor<E extends ExecutorLike>(
  options: GetExecutorTypedOptions<E>,
): Promise<ExecutorInfo> {
  return await getExecutorWith(defaultCliDeps, options);
}

async function getExecutorWith<E extends ExecutorLike>(
  deps: CliDeps,
  options: GetExecutorTypedOptions<E>,
): Promise<ExecutorInfo> {
  return await withCallSignal(options.signal, async (call) => {
    const name = options.executor.name;
    const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
      profile: options.profile,
      workspaceId: options.workspaceId,
      call,
    });

    try {
      const executor = await resolveExecutor(client, workspaceId, name);
      return toExecutorInfo(executor);
    } catch (error) {
      if (error instanceof ConnectError && error.code === Code.NotFound) {
        throw CLIError({
          code: "EXECUTOR_NOT_FOUND",
          message: `Executor '${name}' not found.`,
          cause: error,
        });
      }
      throw error;
    }
  });
}

export const getCommand = defineAppCommand({
  name: "get",
  description: "Get executor details",
  args: z.strictObject({
    ...workspaceArgs,
    ...nameArgs,
  }),
  run: async (args) => {
    const executor = await getExecutorWith(cliDeps(args), {
      executor: { name: args.name },
      workspaceId: args["workspace-id"],
      profile: args.profile,
    });

    logger.out(executor, {
      display: {
        triggerConfig: null,
        targetConfig: null,
      },
    });
  },
});
