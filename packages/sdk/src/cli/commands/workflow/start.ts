import { arg } from "@politty/zod";
import { z } from "zod";
import { deploymentArgs, parseDuration, resolveMachineUserInputSource } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { cliDeps } from "#/cli/platform/deps";
import { logger } from "#/cli/ui/logger";
import { nameArgs, waitArgs } from "#/cli/workflow/args";
import { startWorkflowByName } from "#/cli/workflow/start";
import { printWorkflowWaitResult } from "#/cli/workflow/wait-output";

export const startCommand = defineAppCommand({
  name: "start",
  description: "Start a workflow execution.",
  args: z.strictObject({
    ...deploymentArgs,
    ...nameArgs,
    "machine-user": arg(z.string().optional(), {
      alias: "m",
      description:
        "Machine user name, or `<auth>/<name>` to name its Auth service too. Falls back to the active profile's default machine user.",
      env: "TAILOR_PLATFORM_MACHINE_USER_NAME",
    }),
    arg: arg(z.string().optional(), {
      alias: "a",
      description: "Workflow argument (JSON string)",
    }),
    ...waitArgs,
  }),
  run: async (args) => {
    const deps = cliDeps(args);
    const { executionId, wait } = await startWorkflowByName(deps, {
      name: args.name,
      machineUser: args["machine-user"],
      machineUserSource: resolveMachineUserInputSource(args["machine-user"]),
      arg: args.arg,
      workspaceId: args["workspace-id"],
      profile: args.profile,
      configPath: args.config,
      interval: parseDuration(args.interval),
    });
    const jsonOutput = logger.jsonMode;

    logger.info(`Execution ID: ${executionId}`, { mode: "stream" });

    if (args.wait) {
      const result = await wait({
        showProgress: !jsonOutput,
        timeout: parseDuration(args.timeout),
        until: args.until,
      });
      await printWorkflowWaitResult(deps, result, {
        executionId,
        workspaceId: args["workspace-id"],
        profile: args.profile,
        logs: args.logs,
        until: args.until,
      });
    } else {
      logger.out({ executionId });
    }
  },
});
