import { z } from "zod";
import { organizationArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { parseOptions } from "#/cli/args/parse-options";
import { CLIError } from "#/cli/errors/errors";
import { initOperatorClient } from "#/cli/platform/client";
import { loadAccessToken } from "#/cli/platform/context";
import { humanizeRelativeTime } from "#/cli/ui/format";
import { logger } from "#/cli/ui/logger";
import { organizationInfo, type OrganizationInfo } from "./transform";

// strip unknown keys
const getOrganizationOptionsSchema = z.object({
  organizationId: z.uuid({ message: "organization-id must be a valid UUID" }),
});

export type GetOrganizationOptions = z.input<typeof getOrganizationOptionsSchema>;

/**
 * Get detailed information about an organization.
 * @param options - Organization get options
 * @returns Organization details
 */
export async function getOrganization(options: GetOrganizationOptions): Promise<OrganizationInfo> {
  const validated = parseOptions(getOrganizationOptionsSchema, options);

  const accessToken = await loadAccessToken();
  const client = await initOperatorClient(accessToken);

  const response = await client.getOrganization({
    organizationId: validated.organizationId,
  });

  if (!response.organization) {
    throw CLIError({
      code: "ORGANIZATION_NOT_FOUND",
      message: `Organization "${validated.organizationId}" not found.`,
    });
  }

  return organizationInfo(response.organization);
}

export const getCommand = defineAppCommand({
  name: "get",
  description: "Show detailed information about an organization.",
  args: z.strictObject({
    ...organizationArgs,
  }),
  run: async (args) => {
    const organization = await getOrganization({
      organizationId: args["organization-id"],
    });

    const formattedOrganization = args.json
      ? organization
      : {
          ...organization,
          createdAt: humanizeRelativeTime(organization.createdAt),
          updatedAt: humanizeRelativeTime(organization.updatedAt),
        };

    logger.out(formattedOrganization);
  },
});
