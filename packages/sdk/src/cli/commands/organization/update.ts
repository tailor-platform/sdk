import { arg } from "@politty/zod";
import { z } from "zod";
import { organizationArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { parseOptions, signalOption, uuidOption } from "#/cli/args/parse-options";
import { assertWritable } from "#/cli/args/readonly-guard";
import { internalError } from "#/cli/errors/errors";
import { withCallSignal } from "#/cli/platform/call-signal";
import { cliDeps, type CliDeps, defaultCliDeps } from "#/cli/platform/deps";
import { loadOperatorClient } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";
import { organizationInfo, type OrganizationInfo } from "./transform";

// strip unknown keys
const updateOrganizationOptionsSchema = z.object({
  organizationId: uuidOption("organizationId", "organization-id"),
  name: z.string().min(1, "Name must not be empty"),
  /**
   * Stops the call before it renames the organization, rejecting with the signal's reason; once
   * that request is sent, the call finishes.
   */
  signal: signalOption(),
});

export type UpdateOrganizationOptions = z.input<typeof updateOrganizationOptionsSchema>;

/**
 * Update an organization's name.
 * @param options - Organization update options
 * @returns Updated organization details
 */
export async function updateOrganization(
  options: UpdateOrganizationOptions,
): Promise<OrganizationInfo> {
  return await updateOrganizationWith(defaultCliDeps, options);
}

async function updateOrganizationWith(
  deps: CliDeps,
  options: UpdateOrganizationOptions,
): Promise<OrganizationInfo> {
  const validated = parseOptions(updateOrganizationOptionsSchema, options);

  return await withCallSignal(validated.signal, async (call) => {
    const client = await loadOperatorClient(deps, { call });

    const response = await client.updateOrganization({
      organizationId: validated.organizationId,
      organizationName: validated.name,
    });

    if (!response.organization) {
      throw internalError(`Failed to update organization "${validated.organizationId}".`);
    }

    return organizationInfo(response.organization);
  });
}

export const updateCommand = defineAppCommand({
  name: "update",
  description: "Update an organization's name.",
  args: z.strictObject({
    ...organizationArgs,
    name: arg(z.string(), {
      alias: "n",
      description: "New organization name",
    }),
  }),
  run: async (args) => {
    await assertWritable();
    const organization = await updateOrganizationWith(cliDeps(args), {
      organizationId: args["organization-id"],
      name: args.name,
    });

    if (!logger.jsonMode) {
      logger.success(`Organization "${organization.name}" updated successfully.`);
    }

    logger.out(organization);
  },
});
