import { z } from "zod";
import { workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { logger } from "#/cli/ui/logger";
import { nameArgs } from "#/cli/workflow/args";
import { getWorkflow } from "#/cli/workflow/get";

export const getCommand = defineAppCommand({
  name: "get",
  description: "Get workflow details.",
  args: z.strictObject({
    ...workspaceArgs,
    ...nameArgs,
  }),
  run: async (args) => {
    const workflow = await getWorkflow({
      workflow: { name: args.name },
      workspaceId: args["workspace-id"],
      profile: args.profile,
    });

    logger.out(workflow);
  },
});
