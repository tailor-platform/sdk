import { z } from "zod";
import { workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { cliDeps } from "#/cli/platform/deps";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";
import { currentLockHolder } from "./current";

export const getLockCommand = defineAppCommand({
  name: "get",
  description: "Show which run holds a workspace's deploy lock.",
  args: z.strictObject({
    ...workspaceArgs,
  }),
  run: async (args) => {
    const { client, workspaceId } = await loadOperatorWorkspaceContext(cliDeps(args), {
      profile: args.profile,
      workspaceId: args["workspace-id"],
    });
    const holder = await currentLockHolder(client, workspaceId);

    if (holder || logger.jsonMode) {
      logger.out({ workspaceId, locked: holder !== undefined, ...holder });
    } else {
      logger.info(`No run holds the deploy lock of workspace ${workspaceId}.`);
    }
  },
});
