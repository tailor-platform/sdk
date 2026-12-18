import { loadAccessToken, loadWorkspaceId } from "./context";
import type { OperatorClientOptions } from "./client";
import type { CliDeps } from "./deps";

type LoadOperatorWorkspaceContextOptions = {
  profile?: string | undefined;
  workspaceId?: string | undefined;
  clientOptions?: OperatorClientOptions | undefined;
  /** Stops the wait for the CLI's config file and for a login token's refresh. */
  signal?: AbortSignal | undefined;
};

export async function loadOperatorWorkspaceContext(
  deps: CliDeps,
  options: LoadOperatorWorkspaceContextOptions,
) {
  const accessToken = await loadAccessToken({ profile: options.profile, signal: options.signal });
  const client = await deps.initOperatorClient(accessToken, undefined, options.clientOptions);
  const workspaceId = await loadWorkspaceId({
    profile: options.profile,
    workspaceId: options.workspaceId,
  });
  return { client, workspaceId };
}
