/**
 * E2E check that redeploying an unchanged config plans no changes, for the resources that the
 * Workspace Deploy Test's example/ does not configure: a tenant provider and an Auth connection.
 * src/cli/commands/deploy/drift-check-coverage.test.ts lists which config covers each resource type.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import { aroundAll, describe, expect, test } from "vitest";
import { e2eWorkspaceName } from "../scripts/cleanup-e2e-selection";
import { initOperatorClient } from "../src/cli/shared/client";
import { loadAccessToken } from "../src/cli/shared/context";
import { linkSdk } from "../src/cli/shared/test-helpers/consumer-project";
import { CLI_BUDGET_MS, cliTestTimeout, runCli } from "./cli";
import {
  WORKSPACE_CREATION_ALLOWANCE_MS,
  createTrackedWorkspace,
  trackTempDir,
} from "./globalSetup";

const sdkRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixtureDir = path.join(sdkRoot, "e2e", "fixtures", "redeploy");

describe("E2E: redeploying an unchanged config", { concurrent: false }, () => {
  let workspaceId: string;
  let projectDir: string;

  aroundAll(async (runSuite) => {
    const client = await initOperatorClient(await loadAccessToken());
    workspaceId = await createTrackedWorkspace(
      client,
      e2eWorkspaceName(Date.now().toString(36), { suffix: "redeploy" }),
    );

    using tmp = tempDir("redeploy-e2e-");
    projectDir = tmp.dir;
    trackTempDir(projectDir);
    fs.cpSync(fixtureDir, projectDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, "package.json"), JSON.stringify({ type: "module" }));
    linkSdk(projectDir);

    await runSuite();
  }, WORKSPACE_CREATION_ALLOWANCE_MS);

  test(
    "plans no changes for a tenant provider and an Auth connection",
    async ({ signal }) => {
      const deployArgs = ["deploy", "--config", "tailor.config.ts", "--workspace-id", workspaceId];
      await runCli([...deployArgs, "--yes"], {
        cwd: projectDir,
        timeoutMs: CLI_BUDGET_MS.deploy,
        signal,
      });

      const dryRun = await runCli([...deployArgs, "--dry-run", "--yes", "--json"], {
        cwd: projectDir,
        timeoutMs: CLI_BUDGET_MS.deploy,
        signal,
      });

      const plan = JSON.parse(dryRun.stdout.trim().split("\n").at(-1) ?? "") as {
        summary: Record<string, number>;
        changes: unknown[];
      };
      expect(plan.changes).toEqual([]);
      expect(plan.summary).toMatchObject({ create: 0, update: 0, delete: 0, replace: 0 });
    },
    cliTestTimeout(CLI_BUDGET_MS.deploy, CLI_BUDGET_MS.deploy),
  );
});
