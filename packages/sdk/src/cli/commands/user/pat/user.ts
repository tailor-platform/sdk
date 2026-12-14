import { loadAccessToken } from "#/cli/platform/context";
import type { CliDeps } from "#/cli/platform/deps";

export async function createPatOperatorClient(deps: CliDeps, activeProfile?: string) {
  const accessToken = await loadAccessToken({ profile: activeProfile });
  return await deps.initOperatorClient(accessToken);
}
