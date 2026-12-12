import { z } from "zod";
import { workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { cliDeps } from "#/cli/platform/deps";
import { logger } from "#/cli/ui/logger";
import { nameArgs } from "#/cli/workflow/args";
import { getWorkflowWith } from "#/cli/workflow/get";

export const getCommand = defineAppCommand({
  name: "get",
  description: "Get workflow details.",
  args: z.strictObject({
    ...workspaceArgs,
    ...nameArgs,
  }),
  run: async (args) => {
    const workflow = await getWorkflowWith(cliDeps(args), {
      workflow: { name: args.name },
      workspaceId: args["workspace-id"],
      profile: args.profile,
    });

    logger.out(workflow);
  },
});
