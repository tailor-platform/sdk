import { toJson } from "@bufbuild/protobuf";
import { timestampDate, ValueSchema } from "@bufbuild/protobuf/wkt";
import { z } from "zod";
import { deploymentArgs, type Order, paginationArgs, toPageDirection } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { listAcrossAuthNamespaces, listedAuthNamespaces } from "#/cli/config/auth-applications";
import { loadConfigFile } from "#/cli/config/config-loader";
import { withCallSignal } from "#/cli/platform/call-signal";
import { fetchPaged } from "#/cli/platform/client";
import { cliDeps, type CliDeps, defaultCliDeps } from "#/cli/platform/deps";
import { fetchWithinLimit, reportTruncation } from "#/cli/platform/limit";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";
import type { MachineUserSummary } from "@tailor-platform/tailor-proto/auth_resource_pb";

export interface ListMachineUsersOptions {
  workspaceId?: string | undefined;
  profile?: string | undefined;
  configPath?: string | undefined;
  order?: Order | undefined;
  limit?: number | undefined;
  /** Stops the call, rejecting with the signal's reason. */
  signal?: AbortSignal | undefined;
}

export interface MachineUserInfo {
  id: string;
  name: string;
  /** Auth service the machine user belongs to. */
  authNamespace?: string;
  clientId: string;
  /** @deprecated since 2.30.0 — the Platform no longer returns the secret from list calls, so this is never set; use `machineuser token` instead. codemod: none (no automatic migration exists) */
  clientSecret?: string | undefined;
  createdAt: Date | null;
  updatedAt: Date | null;
  attributes: Record<string, unknown>;
}

/**
 * Map a MachineUserSummary protobuf message to CLI-friendly info.
 * @param user - Machine user resource
 * @param authNamespace - Auth service the machine user belongs to
 * @returns Flattened machine user info
 */
function machineUserInfo(user: MachineUserSummary, authNamespace: string): MachineUserInfo {
  return {
    id: user.id,
    name: user.name,
    authNamespace,
    clientId: user.clientId,
    createdAt: user.createdAt ? timestampDate(user.createdAt) : null,
    updatedAt: user.updatedAt ? timestampDate(user.updatedAt) : null,
    attributes: Object.fromEntries(
      Object.entries(user.attributeMap).map(([key, value]) => [key, toJson(ValueSchema, value)]),
    ),
  };
}

/**
 * List machine users of the config's Auth services.
 * @param options - Machine user listing options
 * @returns List of machine users
 */
export async function listMachineUsers(
  options?: ListMachineUsersOptions,
): Promise<MachineUserInfo[]> {
  return await listMachineUsersWith(defaultCliDeps, options);
}

/**
 * {@link listMachineUsers} with the given Platform access.
 * @param deps - Platform access
 * @param options - Machine user listing options
 * @returns List of machine users
 */
export async function listMachineUsersWith(
  deps: CliDeps,
  options?: ListMachineUsersOptions,
): Promise<MachineUserInfo[]> {
  return await withCallSignal(options?.signal, async (call) => {
    const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
      profile: options?.profile,
      workspaceId: options?.workspaceId,
      call,
    });
    const loaded = await loadConfigFile(options?.configPath);
    const authNamespaces = await listedAuthNamespaces({ client, workspaceId, loaded });

    const pageDirection = toPageDirection(options?.order);
    return await listAcrossAuthNamespaces({
      authNamespaces,
      order: options?.order,
      limit: options?.limit,
      itemLabel: "machine users",
      fetch: async (authNamespace, limit) => {
        const machineUsers = await fetchPaged(
          async (pageToken, pageSize) => {
            const { machineUsers, nextPageToken } = await client.listAuthMachineUsers({
              workspaceId,
              pageToken,
              pageSize,
              authNamespace,
              pageDirection,
            });
            return [machineUsers, nextPageToken];
          },
          { limit },
        );
        return machineUsers.map((user) => machineUserInfo(user, authNamespace));
      },
      createdAt: (user) => user.createdAt,
    });
  });
}

export const listCommand = defineAppCommand({
  name: "list",
  description: "List the machine users of the Auth services the config uses.",
  args: z.strictObject({
    ...deploymentArgs,
    ...paginationArgs(),
  }),
  run: async (args) => {
    // Execute machineuser list logic
    const deps = cliDeps(args);
    const listed = await fetchWithinLimit(args.limit, (limit) =>
      listMachineUsersWith(deps, {
        workspaceId: args["workspace-id"],
        profile: args.profile,
        configPath: args.config,
        order: args.order,
        limit,
      }),
    );
    const machineUsers = listed.items;

    // Show machine users info
    logger.out(machineUsers, { display: { createdAt: null, updatedAt: null } });
    await reportTruncation(listed, args.limit);
  },
});
