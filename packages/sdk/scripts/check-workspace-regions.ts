/**
 * Fails when the regions the Platform offers for workspace creation, in the order it returns
 * them, differ from KNOWN_WORKSPACE_REGIONS, the list `tailor workspace create --help` shows.
 *
 * Usage: pnpm exec tsx scripts/check-workspace-regions.ts (needs `tailor login`)
 */

import { initOperatorClient } from "../src/cli/platform/client";
import { loadAccessToken, loadPlatformClientConfig } from "../src/cli/platform/context";
import { KNOWN_WORKSPACE_REGIONS } from "../src/cli/workspace/regions";

const accessToken = await loadAccessToken({});
const platformConfig = await loadPlatformClientConfig({});
const client = await initOperatorClient(accessToken, platformConfig);
const { regions } = await client.listAvailableWorkspaceRegions({});

if (regions.join(",") !== KNOWN_WORKSPACE_REGIONS.join(",")) {
  console.error(
    `Platform offers: ${regions.join(", ")}\n` +
      `KNOWN_WORKSPACE_REGIONS: ${KNOWN_WORKSPACE_REGIONS.join(", ")}\n` +
      "Update src/cli/workspace/regions.ts, then run `pnpm run docs:update`.",
  );
  process.exit(1);
}
console.log(`Workspace regions match the Platform: ${regions.join(", ")}`);
