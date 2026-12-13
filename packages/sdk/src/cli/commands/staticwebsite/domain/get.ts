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

export const domainGetCommand = defineAppCommand({
  name: "get",
  description: "Get details of a custom domain.",
  args: z.strictObject({
    ...workspaceArgs,
    domain: arg(z.string(), {
      positional: true,
      description: "Custom domain name",
    }),
  }),
  run: async (args) => {
    const { client, workspaceId } = await loadOperatorWorkspaceContext(cliDeps(args), {
      profile: args.profile,
      workspaceId: args["workspace-id"],
    });

    const notFoundErrorMessage = `Custom domain "${args.domain}" not found.`;

    try {
      const { customDomain } = await client.getCustomDomain({
        workspaceId,
        domain: args.domain,
      });

      if (!customDomain) {
        throw CLIError({ code: "STATIC_WEBSITE_DOMAIN_NOT_FOUND", message: notFoundErrorMessage });
      }

      const info = {
        domain: customDomain.domain,
        status: protoEnumLookup(statusLabels, customDomain.status, "unknown"),
        trafficCnameTarget: customDomain.trafficCnameTarget,
        certificateCnameTarget: customDomain.certificateCnameTarget,
        errorMessage: customDomain.errorMessage || undefined,
      };

      logger.out(info);
    } catch (error) {
      if (error instanceof ConnectError && error.code === Code.NotFound) {
        throw CLIError({
          code: "STATIC_WEBSITE_DOMAIN_NOT_FOUND",
          message: notFoundErrorMessage,
          cause: error,
        });
      }
      throw error;
    }
  },
});
