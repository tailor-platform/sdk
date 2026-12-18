import { type Order, toPageDirection } from "#/cli/args/args";
import { parseOptions } from "#/cli/args/parse-options";
import { withCallSignal } from "#/cli/platform/call-signal";
import { fetchPaged, type PlatformClientConfig } from "#/cli/platform/client";
import {
  fetchLatestToken,
  loadAccessToken,
  loadPlatformClientConfig,
  readPlatformConfig,
} from "#/cli/platform/context";
import { type CliDeps, defaultCliDeps } from "#/cli/platform/deps";
import { fetchWithinLimit, type LimitedItems } from "#/cli/platform/limit";
import { loadOperatorClient } from "#/cli/platform/operator-context";
import { profileNameSchema } from "#/cli/workspace/profile-name";
import { omitUndefined } from "#/utils/omit-undefined";
import { fetchReportedExpiries, type ReportedExpiry } from "./expiry";
import { workspaceInfosWithFolderNames, type WorkspaceInfo } from "./transform";

export interface ListWorkspacesOptions {
  order?: Order | undefined;
  limit?: number | undefined;
  profile?: string | undefined;
  /** Stops the call, rejecting with the signal's reason. */
  signal?: AbortSignal | undefined;
}

export interface ListWorkspacesOfUserOptions {
  /** Stops the call, rejecting with the signal's reason. */
  signal?: AbortSignal | undefined;
}

type WorkspaceListingOptions = Omit<ListWorkspacesOptions, "signal">;

/** A listed workspace, plus the prune expiry it records. */
export type WorkspaceInfoWithExpiry = WorkspaceInfo & { expiresAt: ReportedExpiry };

/**
 * List workspaces with an optional order and limit.
 * @param options - Workspace listing options
 * @returns List of workspaces
 */
export async function listWorkspaces(options?: ListWorkspacesOptions): Promise<WorkspaceInfo[]> {
  return await listWorkspacesWith(defaultCliDeps, options);
}

/**
 * {@link listWorkspaces} with the given Platform access.
 * @param deps - Platform access
 * @param options - Workspace listing options
 * @returns List of workspaces
 */
export async function listWorkspacesWith(
  deps: CliDeps,
  options?: ListWorkspacesOptions,
): Promise<WorkspaceInfo[]> {
  const profile = parseOptions(profileNameSchema.optional(), options?.profile);
  return await withCallSignal(options?.signal, async (call) => {
    const client = await loadOperatorClient(deps, { profile, profilePlatform: true, call });
    return await listWorkspacesWithClient(client, options);
  });
}

/**
 * List the workspaces a logged-in user can see, before any profile exists for them.
 * @param user - User name or email registered by `tailor login`
 * @param platformConfig - Platform to ask; defaults to `TAILOR_PLATFORM_URL`, then the default platform
 * @param options - The signal that stops the call
 * @returns Workspaces of the platform
 */
export async function listWorkspacesOfUser(
  user: string,
  platformConfig?: PlatformClientConfig,
  options?: ListWorkspacesOfUserOptions,
): Promise<WorkspaceInfo[]> {
  return await withCallSignal(options?.signal, async (call) => {
    const { accessToken } = await fetchLatestToken(await readPlatformConfig(), user, {
      platformConfig,
      signal: call.signal,
    });
    return await listWorkspacesWithClient(
      call.bind(await defaultCliDeps.initOperatorClient(accessToken, platformConfig)),
    );
  });
}

/**
 * List workspaces along with the prune expiry each one records, and whether `limit` left any out.
 *
 * The expiries are read per workspace, so this stays out of the plain listing
 * path that deploy uses to pick a workspace.
 * @param deps - Platform access
 * @param options - Workspace listing options
 * @returns Workspaces, each carrying its recorded expiry, and whether more exist beyond the limit
 */
export async function listWorkspacesWithExpiry(
  deps: CliDeps,
  options?: WorkspaceListingOptions,
): Promise<LimitedItems<WorkspaceInfoWithExpiry>> {
  const profile = parseOptions(profileNameSchema.optional(), options?.profile);
  const accessToken = await loadAccessToken({ profile });
  const platformConfig = await loadPlatformClientConfig({ profile });
  const client = await deps.initOperatorClient(accessToken, platformConfig);
  const listed = await fetchWithinLimit(options?.limit, (limit) =>
    fetchWorkspaces(client, { ...options, limit }),
  );
  const workspaces = await workspaceInfosWithFolderNames(client, listed.items);
  const expiries = await fetchReportedExpiries(
    client,
    workspaces.map(({ id }) => id),
  );
  return {
    items: workspaces.map((workspace, index) => {
      const expiresAt = expiries[index];
      return { ...workspace, expiresAt: expiresAt === undefined ? "unavailable" : expiresAt };
    }),
    truncated: listed.truncated,
  };
}

/**
 * List workspaces using an existing Operator client.
 * @param client - Authenticated Operator client
 * @param options - Workspace listing options
 * @returns List of workspaces
 */
export async function listWorkspacesWithClient(
  client: Parameters<typeof workspaceInfosWithFolderNames>[0],
  options?: WorkspaceListingOptions,
): Promise<WorkspaceInfo[]> {
  return workspaceInfosWithFolderNames(client, await fetchWorkspaces(client, options));
}

async function fetchWorkspaces(
  client: Parameters<typeof workspaceInfosWithFolderNames>[0],
  options?: WorkspaceListingOptions,
) {
  const pageDirection = toPageDirection(options?.order);
  return fetchPaged(
    async (pageToken, pageSize) => {
      const { workspaces, nextPageToken } = await client.listWorkspaces(
        omitUndefined({
          pageToken,
          pageSize,
          pageDirection,
        }),
      );
      return [workspaces, nextPageToken];
    },
    { limit: options?.limit },
  );
}
