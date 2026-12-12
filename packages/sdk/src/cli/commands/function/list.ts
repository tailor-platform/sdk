import { Code, ConnectError } from "@connectrpc/connect";
import { z } from "zod";
import { paginationArgs, toPageDirection, workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { parseOptions } from "#/cli/args/parse-options";
import { fetchPaged } from "#/cli/platform/client";
import { cliDeps, type CliDeps, defaultCliDeps } from "#/cli/platform/deps";
import { fetchWithinLimit, reportTruncation } from "#/cli/platform/limit";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";
import { omitUndefined } from "#/utils/omit-undefined";
import { functionRegistryInfo, type FunctionRegistryInfo } from "./transform";

// strip unknown keys
const listFunctionRegistriesOptionsSchema = z.object({
  workspaceId: z.uuid({ message: "workspace-id must be a valid UUID" }).optional(),
  profile: z.string().optional(),
  order: z.enum(["asc", "desc"]).optional(),
  limit: z.coerce.number().int().nonnegative().optional(),
});

export type ListFunctionRegistriesOptions = z.input<typeof listFunctionRegistriesOptionsSchema>;

async function loadOptions(deps: CliDeps, options: ListFunctionRegistriesOptions) {
  const validated = parseOptions(listFunctionRegistriesOptionsSchema, options);

  const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
    profile: validated.profile,
    workspaceId: validated.workspaceId,
  });

  return {
    client,
    workspaceId,
    order: validated.order,
    limit: validated.limit,
  };
}

/**
 * List function registries in a workspace with optional pagination.
 * @param options - Function registry listing options
 * @returns List of function registries
 */
export async function listFunctionRegistries(
  options: ListFunctionRegistriesOptions,
): Promise<FunctionRegistryInfo[]> {
  return await listFunctionRegistriesWith(defaultCliDeps, options);
}

/**
 * {@link listFunctionRegistries} with the given Platform access.
 * @param deps - Platform access
 * @param options - Function registry listing options
 * @returns List of function registries
 */
export async function listFunctionRegistriesWith(
  deps: CliDeps,
  options: ListFunctionRegistriesOptions,
): Promise<FunctionRegistryInfo[]> {
  const { client, workspaceId, order, limit } = await loadOptions(deps, options);
  const pageDirection = toPageDirection(order);

  const registries = await fetchPaged(
    async (pageToken, pageSize) => {
      try {
        const { functions, nextPageToken } = await client.listFunctionRegistries(
          omitUndefined({
            workspaceId,
            pageToken,
            pageSize,
            sortBy: "updated_at",
            pageDirection,
          }),
        );
        return [functions, nextPageToken];
      } catch (error) {
        if (error instanceof ConnectError && error.code === Code.NotFound) {
          return [[], ""];
        }
        throw error;
      }
    },
    { limit },
  );

  return registries.map(functionRegistryInfo);
}

export const listCommand = defineAppCommand({
  name: "list",
  description: "List function registries in a workspace",
  args: z.strictObject({
    ...workspaceArgs,
    ...paginationArgs(),
  }),
  run: async (args) => {
    const deps = cliDeps(args);
    const listed = await fetchWithinLimit(args.limit, (limit) =>
      listFunctionRegistriesWith(deps, {
        workspaceId: args["workspace-id"],
        profile: args.profile,
        order: args.order,
        limit,
      }),
    );
    logger.out(listed.items);
    await reportTruncation(listed, args.limit);
  },
});
