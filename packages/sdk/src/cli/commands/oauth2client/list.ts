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
import { type OAuth2ClientInfo, toOAuth2ClientInfo } from "./transform";

export interface ListOAuth2ClientsOptions {
  workspaceId?: string | undefined;
  profile?: string | undefined;
  configPath?: string | undefined;
  order?: Order | undefined;
  limit?: number | undefined;
  /** Stops the call, rejecting with the signal's reason. */
  signal?: AbortSignal | undefined;
}

/**
 * List OAuth2 clients of the config's Auth services.
 * @param options - OAuth2 client listing options
 * @returns List of OAuth2 clients
 */
export async function listOAuth2Clients(
  options?: ListOAuth2ClientsOptions,
): Promise<OAuth2ClientInfo[]> {
  return await listOAuth2ClientsWith(defaultCliDeps, options);
}

/**
 * {@link listOAuth2Clients} with the given Platform access.
 * @param deps - Platform access
 * @param options - OAuth2 client listing options
 * @returns List of OAuth2 clients
 */
export async function listOAuth2ClientsWith(
  deps: CliDeps,
  options?: ListOAuth2ClientsOptions,
): Promise<OAuth2ClientInfo[]> {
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
      itemLabel: "OAuth2 clients",
      fetch: async (authNamespace, limit) => {
        const oauth2Clients = await fetchPaged(
          async (pageToken, pageSize) => {
            const { oauth2Clients, nextPageToken } = await client.listAuthOAuth2Clients({
              workspaceId,
              pageToken,
              pageSize,
              namespaceName: authNamespace,
              pageDirection,
            });
            return [oauth2Clients, nextPageToken];
          },
          { limit },
        );
        return oauth2Clients.map((oauth2Client) => toOAuth2ClientInfo(oauth2Client, authNamespace));
      },
      createdAt: (oauth2Client) => oauth2Client.createdAt,
    });
  });
}

export const listCommand = defineAppCommand({
  name: "list",
  description: "List the OAuth2 clients of the Auth services the config uses.",
  args: z.strictObject({
    ...deploymentArgs,
    ...paginationArgs(),
  }),
  run: async (args) => {
    const deps = cliDeps(args);
    const listed = await fetchWithinLimit(args.limit, (limit) =>
      listOAuth2ClientsWith(deps, {
        workspaceId: args["workspace-id"],
        profile: args.profile,
        configPath: args.config,
        order: args.order,
        limit,
      }),
    );
    const oauth2Clients = listed.items;

    logger.out(oauth2Clients);
    await reportTruncation(listed, args.limit);
  },
});
