import { arg } from "@politty/zod";
import { ListWorkflowExecutionsRequestSchema } from "@tailor-platform/tailor-proto/workflow_pb";
import { z } from "zod";
import { pagedLogArgs, parseDuration, workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { cliDeps } from "#/cli/platform/deps";
import { fetchWithinLimit, reportTruncation } from "#/cli/platform/limit";
import { logger } from "#/cli/ui/logger";
import { waitArgs } from "#/cli/workflow/args";
import {
  type WorkflowExecutionDetailInfo,
  listWorkflowExecutionsWith,
  getWorkflowExecutionWith,
  printExecutionWithLogs,
} from "#/cli/workflow/executions";
import {
  getWorkflowWaitFailure,
  waitForWorkflowExecutionById,
  type WorkflowWaitResult,
} from "#/cli/workflow/waiter";
import { requestStringSchema } from "#/parser/service/common";

export const executionsCommand = defineAppCommand({
  name: "executions",
  description: "List or get workflow executions.",
  args: z.strictObject({
    ...workspaceArgs,
    ...pagedLogArgs,
    "execution-id": arg(z.string().optional(), {
      positional: true,
      description: "Execution ID (if provided, shows details)",
    }),
    "workflow-name": arg(
      requestStringSchema(ListWorkflowExecutionsRequestSchema.field.workflowName).optional(),
      {
        alias: "n",
        description: "Filter by workflow name (list mode only)",
      },
    ),
    status: arg(z.string().optional(), {
      alias: "s",
      description: "Filter by status (list mode only)",
    }),
    ...waitArgs,
    logs: arg(z.boolean().default(false), {
      description: "Display job execution logs (detail mode only)",
    }),
  }),
  run: async (args) => {
    const jsonOutput = logger.jsonMode;
    const deps = cliDeps(args);
    if (args.executionId) {
      const interval = parseDuration(args.interval);

      if (!jsonOutput) {
        logger.info(`Execution ID: ${args.executionId}`, { mode: "stream" });
      }

      if (args.wait) {
        const result = await waitForWorkflowExecutionById(deps, {
          executionId: args.executionId,
          workspaceId: args["workspace-id"],
          profile: args.profile,
          interval,
          timeout: parseDuration(args.timeout),
          until: args.until,
          showProgress: !jsonOutput,
          trackJobs: true,
        });

        if (args.logs && !jsonOutput) {
          const { execution } = await getWorkflowExecutionWith(deps, {
            executionId: args.executionId,
            workspaceId: args["workspace-id"],
            profile: args.profile,
            logs: true,
          });
          printExecutionWithLogs(execution);
        } else if (args.logs) {
          const { execution } = await getWorkflowExecutionWith(deps, {
            executionId: args.executionId,
            workspaceId: args["workspace-id"],
            profile: args.profile,
            logs: true,
          });
          const output: WorkflowWaitResult & Pick<WorkflowExecutionDetailInfo, "jobDetails"> = {
            ...result,
            jobDetails: execution.jobDetails,
          };
          logger.out(output);
        } else {
          logger.out(result);
        }

        const failure = getWorkflowWaitFailure(result, args.until);
        if (failure) {
          throw failure;
        }
        return;
      }

      const { execution } = await getWorkflowExecutionWith(deps, {
        executionId: args.executionId,
        workspaceId: args["workspace-id"],
        profile: args.profile,
        interval,
        logs: args.logs,
      });

      if (args.logs && !jsonOutput) {
        printExecutionWithLogs(execution);
      } else {
        logger.out(execution);
      }
    } else {
      const listed = await fetchWithinLimit(args.limit, (limit) =>
        listWorkflowExecutionsWith(deps, {
          workspaceId: args["workspace-id"],
          profile: args.profile,
          workflow:
            args["workflow-name"] === undefined ? undefined : { name: args["workflow-name"] },
          status: args.status,
          order: args.order,
          limit,
        }),
      );
      const executions = listed.items;
      logger.out(executions);
      await reportTruncation(listed, args.limit);
    }
  },
});
