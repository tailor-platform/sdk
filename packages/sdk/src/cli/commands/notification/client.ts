import { loadAccessToken } from "#/cli/platform/context";
import type { CliDeps } from "#/cli/platform/deps";

/**
 * Create an operator client for the caller's own notification inbox. The inbox is per user, so
 * only the profile (for its token) is needed, never a workspace.
 * @param deps - Platform access
 * @param activeProfile - Profile name from `--profile`, if any
 * @returns Operator client authenticated as the current user
 */
export async function createNotificationClient(deps: CliDeps, activeProfile?: string) {
  const accessToken = await loadAccessToken({ profile: activeProfile });
  return await deps.initOperatorClient(accessToken);
}
