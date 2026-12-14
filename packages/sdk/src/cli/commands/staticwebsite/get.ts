import { Code, ConnectError } from "@connectrpc/connect";
import { arg } from "@politty/zod";
import { z } from "zod";
import { workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { CLIError } from "#/cli/errors/errors";
import { cliDeps } from "#/cli/platform/deps";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";

export const getCommand = defineAppCommand({
  name: "get",
  description: "Get details of a specific static website.",
  args: z.strictObject({
    ...workspaceArgs,
    name: arg(z.string(), {
      positional: true,
      description: "Static website name",
    }),
  }),
  run: async (args) => {
    const { client, workspaceId } = await loadOperatorWorkspaceContext(cliDeps(args), {
      profile: args.profile,
      workspaceId: args["workspace-id"],
    });

    const notFoundErrorMessage = `Static website "${args.name}" not found.`;

    try {
      const { staticwebsite } = await client.getStaticWebsite({
        workspaceId,
        name: args.name,
      });

      if (!staticwebsite) {
        throw CLIError({ code: "STATIC_WEBSITE_NOT_FOUND", message: notFoundErrorMessage });
      }

      const info = {
        workspaceId,
        name: staticwebsite.name,
        description: staticwebsite.description,
        url: staticwebsite.url,
        allowedIpAddresses: staticwebsite.allowedIpAddresses,
      };

      logger.out(info, {
        display: { allowedIpAddresses: (value) => (value as string[]).join("\n") },
      });
    } catch (error) {
      if (error instanceof ConnectError && error.code === Code.NotFound) {
        throw CLIError({
          code: "STATIC_WEBSITE_NOT_FOUND",
          message: notFoundErrorMessage,
          cause: error,
        });
      }
      throw error;
    }
  },
});
