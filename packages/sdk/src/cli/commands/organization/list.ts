import { arg } from "@politty/zod";
import { z } from "zod";
import { positiveIntArg } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { withCallSignal } from "#/cli/platform/call-signal";
import { cliDeps, type CliDeps, defaultCliDeps } from "#/cli/platform/deps";
import { fetchWithinLimit, reportTruncation } from "#/cli/platform/limit";
import { loadOperatorClient } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";
import { userOrganizationInfo, type UserOrganizationInfo } from "./transform";

export interface ListOrganizationsOptions {
  limit?: number | undefined;
  /** Stops the call, rejecting with the signal's reason. */
  signal?: AbortSignal | undefined;
}

/**
 * List organizations the current user belongs to.
 * @param options - Organization listing options
 * @returns List of user organizations
 */
export async function listOrganizations(
  options?: ListOrganizationsOptions,
): Promise<UserOrganizationInfo[]> {
  return await listOrganizationsWith(defaultCliDeps, options);
}

/**
 * {@link listOrganizations} with the given Platform access.
 * @param deps - Platform access
 * @param options - Organization listing options
 * @returns List of user organizations
 */
export async function listOrganizationsWith(
  deps: CliDeps,
  options?: ListOrganizationsOptions,
): Promise<UserOrganizationInfo[]> {
  const limit = options?.limit;
  return await withCallSignal(options?.signal, async (call) => {
    const client = await loadOperatorClient(deps, { call });

    const { userOrganizations } = await client.listUserOrganizations({});
    const results = userOrganizations.map(userOrganizationInfo);

    if (limit !== undefined) {
      return results.slice(0, limit);
    }
    return results;
  });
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
    const deps = cliDeps(args);
    const listed = await fetchWithinLimit(args.limit, (limit) =>
      listOrganizationsWith(deps, { limit }),
    );
    logger.out(listed.items);
    await reportTruncation(listed, args.limit);
  },
});
