import { loadAccessToken, loadPlatformClientConfig, loadWorkspaceId } from "./context";
import type { CallScope } from "./call-signal";
import type { OperatorClient, OperatorClientOptions } from "./client";
import type { CliDeps } from "./deps";

type LoadOperatorWorkspaceContextOptions = {
  profile?: string | undefined;
  workspaceId?: string | undefined;
  clientOptions?: OperatorClientOptions | undefined;
  /** Stops the wait for the CLI's config file and for a login token's refresh. */
  signal?: AbortSignal | undefined;
  /** Call the client is bound to; its signal replaces `signal` for those waits. */
  call?: CallScope | undefined;
};

export async function loadOperatorWorkspaceContext(
  deps: CliDeps,
  options: LoadOperatorWorkspaceContextOptions,
) {
  const accessToken = await loadAccessToken({
    profile: options.profile,
    signal: options.call?.signal ?? options.signal,
  });
  const client = await deps.initOperatorClient(accessToken, undefined, options.clientOptions);
  const workspaceId = await loadWorkspaceId({
    profile: options.profile,
    workspaceId: options.workspaceId,
  });
  return { client: options.call ? options.call.bind(client) : client, workspaceId };
}

type LoadOperatorClientOptions = {
  profile?: string | undefined;
  /** Whether the client connects to the Platform the profile names, rather than the token's. */
  profilePlatform?: boolean | undefined;
  /** Call the client is bound to; its signal also stops the token load. */
  call?: CallScope | undefined;
};

/**
 * Create an Operator client with the profile's token, for a command that needs no workspace.
 * @param deps - Platform access
 * @param options - Profile, whether to use its Platform settings, and the call to bind to
 * @returns The client
 */
export async function loadOperatorClient(
  deps: CliDeps,
  options: LoadOperatorClientOptions = {},
): Promise<OperatorClient> {
  const accessToken = await loadAccessToken({
    profile: options.profile,
    signal: options.call?.signal,
  });
  const client = options.profilePlatform
    ? await deps.initOperatorClient(
        accessToken,
        await loadPlatformClientConfig({ profile: options.profile }),
      )
    : await deps.initOperatorClient(accessToken);
  return options.call ? options.call.bind(client) : client;
}
