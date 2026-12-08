import type { CliDeps } from "#/cli/platform/deps";

export async function createPatOperatorClient(deps: CliDeps, activeProfile?: string) {
  const accessToken = await deps.loadAccessToken({ profile: activeProfile });
  return await deps.initOperatorClient(accessToken);
}
