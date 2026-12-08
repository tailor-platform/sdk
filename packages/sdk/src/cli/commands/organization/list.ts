import { arg } from "@politty/zod";
import { z } from "zod";
import { positiveIntArg } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { initOperatorClient } from "#/cli/platform/client";
import { loadAccessToken } from "#/cli/platform/context";
import { fetchWithinLimit, reportTruncation } from "#/cli/platform/limit";
import { logger } from "#/cli/ui/logger";
import { userOrganizationInfo, type UserOrganizationInfo } from "./transform";

export interface ListOrganizationsOptions {
  limit?: number | undefined;
}

/**
 * List organizations the current user belongs to.
 * @param options - Organization listing options
 * @returns List of user organizations
 */
export async function listOrganizations(
  options?: ListOrganizationsOptions,
): Promise<UserOrganizationInfo[]> {
  const limit = options?.limit;
  const accessToken = await loadAccessToken();
  const client = await initOperatorClient(accessToken);

  const { userOrganizations } = await client.listUserOrganizations({});
  const results = userOrganizations.map(userOrganizationInfo);

  if (limit !== undefined) {
    return results.slice(0, limit);
  }
  return results;
}

export const listCommand = defineAppCommand({
  name: "list",
  description: "List organizations you belong to.",
  args: z.strictObject({
    limit: arg(positiveIntArg.optional(), {
      alias: "l",
      description: "Maximum number of organizations to list",
    }),
  }),
  run: async (args) => {
    const listed = await fetchWithinLimit(args.limit, (limit) => listOrganizations({ limit }));
    logger.out(listed.items);
    await reportTruncation(listed, args.limit);
  },
});
