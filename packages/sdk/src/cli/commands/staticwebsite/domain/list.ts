import { Code, ConnectError } from "@connectrpc/connect";
import { arg } from "@politty/zod";
import { z } from "zod";
import { workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { CLIError } from "#/cli/errors/errors";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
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
    const { client, workspaceId } = await loadOperatorWorkspaceContext({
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
        if (logger.jsonMode) {
          logger.out([]);
        }
        return;
      }

      const formatted = customDomains.map((d) => ({
        domain: d.domain,
        // platform may return enum values newer than this SDK
        // oxlint-disable-next-line typescript/no-unnecessary-condition
        status: statusLabels[d.status] ?? "unknown",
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
