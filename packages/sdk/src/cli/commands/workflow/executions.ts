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
  listWorkflowExecutionsWith,
  getWorkflowExecutionWith,
  printExecutionWarnings,
  printExecutionWithLogs,
} from "#/cli/workflow/executions";
import { printWorkflowWaitResult, renderWorkflowWait } from "#/cli/workflow/wait-output";
import { waitForWorkflowExecutionById } from "#/cli/workflow/waiter";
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
    const executionId = args.executionId;
    if (executionId) {
      const interval = parseDuration(args.interval);

      if (!jsonOutput) {
        logger.info(`Execution ID: ${executionId}`, { mode: "stream" });
      }

      if (args.wait) {
        const result = await renderWorkflowWait((onProgress) =>
          waitForWorkflowExecutionById(deps, {
            executionId,
            workspaceId: args["workspace-id"],
            profile: args.profile,
            interval,
            timeout: parseDuration(args.timeout),
            until: args.until,
            trackJobs: true,
            onProgress,
          }),
        );

        await printWorkflowWaitResult(deps, result, {
          executionId,
          workspaceId: args["workspace-id"],
          profile: args.profile,
          logs: args.logs,
          until: args.until,
        });
        return;
      }

      const { execution } = await getWorkflowExecutionWith(deps, {
        executionId,
        workspaceId: args["workspace-id"],
        profile: args.profile,
        interval,
        logs: args.logs,
      });
      printExecutionWarnings(execution);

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
