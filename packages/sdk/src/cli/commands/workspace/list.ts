import { arg } from "@politty/zod";
import { z } from "zod";
import { paginationArgs } from "#/cli/shared/args";
import { defineAppCommand } from "#/cli/shared/command";
import { reportTruncation } from "#/cli/shared/limit";
import { logger } from "#/cli/shared/logger";
import { profileNameSchema } from "#/cli/shared/profile-name";
import { listWorkspacesWithExpiry } from "#/cli/workspace/list";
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
    const workspaces = await listWorkspacesWithExpiry({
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
