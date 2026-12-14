import { arg } from "@politty/zod";
import { z } from "zod";
import { paginationArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { cliDeps } from "#/cli/platform/deps";
import { reportTruncation } from "#/cli/platform/limit";
import { logger } from "#/cli/ui/logger";
import { listWorkspacesWithExpiry } from "#/cli/workspace/list";
import { profileNameSchema } from "#/cli/workspace/profile-name";
import { workspaceNameTransformer } from "#/cli/workspace/transform";

export const listCommand = defineAppCommand({
  name: "list",
  description: "List all Tailor Platform workspaces.",
  args: z.strictObject({
    ...paginationArgs(),
    profile: arg(profileNameSchema.optional(), {
      description: "Workspace profile used for authentication and Platform selection",
      env: "TAILOR_PLATFORM_PROFILE",
    }),
  }),
  run: async (args) => {
    const workspaces = await listWorkspacesWithExpiry(cliDeps(args), {
      order: args.order,
      limit: args.limit,
      profile: args.profile,
    });
    logger.out(workspaces.items, {
      display: {
        name: workspaceNameTransformer,
        folderName: null,
        organizationId: null,
        folderId: null,
        updatedAt: null,
      },
    });
    await reportTruncation(workspaces, args.limit);
  },
});
