import { z } from "zod";
import { organizationArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { parseOptions, signalOption, uuidOption } from "#/cli/args/parse-options";
import { withCallSignal } from "#/cli/platform/call-signal";
import { getOrThrow } from "#/cli/platform/client";
import { cliDeps, type CliDeps, defaultCliDeps } from "#/cli/platform/deps";
import { loadOperatorClient } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";
import { organizationInfo, type OrganizationInfo } from "./transform";

// strip unknown keys
const getOrganizationOptionsSchema = z.object({
  organizationId: uuidOption("organizationId", "organization-id"),
  /** Stops the call, rejecting with the signal's reason. */
  signal: signalOption(),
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

  return await withCallSignal(validated.signal, async (call) => {
    const client = await loadOperatorClient(deps, { call });

    const { organizationId } = validated;
    const organization = await getOrThrow(
      async () => (await client.getOrganization({ organizationId })).organization,
      {
        code: "ORGANIZATION_NOT_FOUND",
        message: `Organization "${organizationId}" not found.`,
        context: { organizationId },
      },
    );

    return organizationInfo(organization);
  });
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
