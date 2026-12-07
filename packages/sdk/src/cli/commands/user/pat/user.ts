import { initOperatorClient } from "#/cli/platform/client";
import { loadAccessToken } from "#/cli/platform/context";

export async function createPatOperatorClient(activeProfile?: string) {
  const accessToken = await loadAccessToken({ profile: activeProfile });
  return await initOperatorClient(accessToken);
}
