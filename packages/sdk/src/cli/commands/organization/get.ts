import { z } from "zod";
import { organizationArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { parseOptions } from "#/cli/args/parse-options";
import { CLIError } from "#/cli/errors/errors";
import { loadAccessToken } from "#/cli/platform/context";
import { cliDeps, type CliDeps, defaultCliDeps } from "#/cli/platform/deps";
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
  return await getOrganizationWith(defaultCliDeps, options);
}

async function getOrganizationWith(
  deps: CliDeps,
  options: GetOrganizationOptions,
): Promise<OrganizationInfo> {
  const validated = parseOptions(getOrganizationOptionsSchema, options);

  const accessToken = await loadAccessToken();
  const client = await deps.initOperatorClient(accessToken);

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
    const organization = await getOrganizationWith(cliDeps(args), {
      organizationId: args["organization-id"],
    });

    logger.out(organization);
  },
});
