import { Code, ConnectError } from "@connectrpc/connect";
import { arg } from "@politty/zod";
import { z } from "zod";
import { workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { CLIError } from "#/cli/errors/errors";
import { cliDeps } from "#/cli/platform/deps";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { protoEnumLookup } from "#/cli/platform/proto-enum";
import { logger } from "#/cli/ui/logger";
import { statusLabels } from "./status";

export const domainListCommand = defineAppCommand({
  name: "list",
  description: "List custom domains for a static website.",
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

    try {
      const { customDomains } = await client.listCustomDomains({
        workspaceId,
        staticWebsiteName: args.name,
      });

      if (customDomains.length === 0) {
        logger.info("No custom domains found.");
        logger.out([]);
        return;
      }

      const formatted = customDomains.map((d) => ({
        domain: d.domain,
        status: protoEnumLookup(statusLabels, d.status, "unknown"),
        trafficCnameTarget: d.trafficCnameTarget,
        certificateCnameTarget: d.certificateCnameTarget,
      }));

      logger.out(formatted);
    } catch (error) {
      if (error instanceof ConnectError && error.code === Code.NotFound) {
        throw CLIError({
          code: "STATIC_WEBSITE_NOT_FOUND",
          message: `Static website "${args.name}" not found.`,
          cause: error,
        });
      }
      throw error;
    }
  },
});
