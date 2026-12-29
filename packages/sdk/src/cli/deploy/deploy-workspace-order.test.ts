import * as fs from "node:fs";
import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { getPlatformBaseUrl } from "#/cli/platform/client";
import { defaultCliDeps } from "#/cli/platform/deps";
import { fakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { tailorArgv } from "#/cli/test-helpers/process-argv";
import { silenceLogger } from "#/cli/test-helpers/silence-logger";
import { logger } from "#/cli/ui/logger";
import { getScopedWaitPoints } from "#/utils/wait-point-registry";

const mocks = vi.hoisted(() => ({
  resolveDeployWorkspace: vi.fn(),
}));

vi.mock("./workspace", () => ({
  resolveDeployWorkspace: mocks.resolveDeployWorkspace,
}));

import { deployFromCLI } from "./cli-deploy";
import { deploy } from "./deploy";
import { saveWorkspaceContext } from "./workspace-context";

const targetWorkspace = "44444444-4444-4444-8444-444444444444";
const otherWorkspace = "55555555-5555-4555-8555-555555555555";
const unlistedWorkspace = "66666666-6666-4666-8666-666666666666";

// Has no id, which CI must allow and each resolution of the app id warns about.
const configKeepingWorkspaceIds = `
import { createWaitPoint, defineConfig } from "@tailor-platform/sdk";
(globalThis.__tailorConfigWorkspaceIds ??= []).push(process.env.TAILOR_PLATFORM_WORKSPACE_ID);
createWaitPoint("target-workspace");
if (process.env.TAILOR_PLATFORM_WORKSPACE_ID === "${unlistedWorkspace}") throw new Error("unlisted");
if (process.env.WORKSPACE_ID_OF_ENV_FILE) {
  process.env.TAILOR_PLATFORM_WORKSPACE_ID ??= process.env.WORKSPACE_ID_OF_ENV_FILE;
}
export default defineConfig({ name: "target-workspace" });
`;

interface WorkspaceIdSources {
  variable?: string | undefined;
  saved?: string | undefined;
  envFile?: string | undefined;
}

async function setUpConfigKeepingWorkspaceIds(sources: WorkspaceIdSources) {
  vi.stubEnv("TAILOR_PLATFORM_WORKSPACE_ID", sources.variable);
  vi.stubEnv("TAILOR_PLATFORM_PROFILE", undefined);
  vi.stubEnv("TAILOR_BUILD_OUTPUT_DIR", ".tailor");
  vi.stubEnv("TAILOR_CI_ALLOW_ID_INJECTION", "true");
  vi.stubEnv("WORKSPACE_ID_OF_ENV_FILE", sources.envFile);
  const state = globalThis as { __tailorConfigWorkspaceIds?: (string | undefined)[] };
  onTestFinished(() => {
    vi.unstubAllEnvs();
    delete state.__tailorConfigWorkspaceIds;
  });
  const dir = tempDirForTest("target-workspace-", {
    parent: path.join(import.meta.dirname, "__test_fixtures__"),
  });
  const configPath = path.join(dir, "tailor.config.ts");
  fs.writeFileSync(configPath, configKeepingWorkspaceIds);
  if (sources.saved) {
    const context = { version: 1 as const, workspaceId: sources.saved };
    await saveWorkspaceContext({ ...context, platformUrl: getPlatformBaseUrl() }, configPath);
  }
  return { configPath, evaluatedIds: () => state.__tailorConfigWorkspaceIds };
}

describe("deploy workspace resolution", () => {
  test("validates the config before resolving or creating a workspace", async () => {
    await expect(deploy({ configPath: "configuration-that-does-not-exist.ts" })).rejects.toThrow(
      "Configuration file not found",
    );
    expect(mocks.resolveDeployWorkspace).not.toHaveBeenCalled();
  });

  test("resolves the workspace after config preflight and before the expensive build", async () => {
    const workspaceError = new Error("workspace resolution stopped deploy");
    mocks.resolveDeployWorkspace.mockRejectedValue(workspaceError);
    const configPath = "src/cli/deploy/__test_fixtures__/tailor.config.ts";

    await expect(
      deployFromCLI(defaultCliDeps, { configPath, dryRun: true, validate: false }, {}),
    ).rejects.toBe(workspaceError);
    expect(mocks.resolveDeployWorkspace).toHaveBeenCalledOnce();
    expect(mocks.resolveDeployWorkspace).toHaveBeenCalledWith(
      defaultCliDeps,
      expect.objectContaining({
        dryRun: true,
        contextTargets: [
          {
            applicationId: expect.any(String),
            configPath: expect.stringContaining("__test_fixtures__/tailor.config.ts"),
          },
        ],
        deployArgs: [
          "deploy",
          "--config",
          expect.stringContaining("tailor.config.ts"),
          "--dry-run",
          "--no-validate",
        ],
      }),
    );
  });

  test("keeps the steps to skip in the suggested retry", async () => {
    const workspaceError = new Error("workspace resolution stopped deploy");
    mocks.resolveDeployWorkspace.mockRejectedValue(workspaceError);
    const configPath = "src/cli/deploy/__test_fixtures__/tailor.config.ts";

    await expect(
      deployFromCLI(
        defaultCliDeps,
        {
          configPath,
          migrationSkipSteps: new Map([
            ["main-db", ["backfillUser", "backfillInvoice"]],
            ["audit", ["copy"]],
          ]),
        },
        {},
      ),
    ).rejects.toBe(workspaceError);
    expect(mocks.resolveDeployWorkspace).toHaveBeenCalledWith(
      defaultCliDeps,
      expect.objectContaining({
        deployArgs: [
          "deploy",
          "--config",
          expect.stringContaining("tailor.config.ts"),
          "--migration-skip-steps",
          "main-db/backfillUser,main-db/backfillInvoice,audit/copy",
        ],
      }),
    );
  });

  test.each([
    { timeout: undefined, lockWaitTimeout: 0, args: [] },
    { timeout: "5m", lockWaitTimeout: 0, args: ["--lock-wait-timeout", "0m"] },
    { timeout: "5m", lockWaitTimeout: 300_000, args: ["--lock-wait-timeout", "5m"] },
  ])(
    "keeps the wait for the deploy lock in the suggested retry: $args",
    async ({ timeout, lockWaitTimeout, args }) => {
      vi.stubEnv("TAILOR_DEPLOY_LOCK_WAIT_TIMEOUT", timeout);
      onTestFinished(() => void vi.unstubAllEnvs());
      mocks.resolveDeployWorkspace.mockRejectedValue(new Error("stopped"));
      const configPath = "src/cli/deploy/__test_fixtures__/tailor.config.ts";

      await expect(
        deployFromCLI(defaultCliDeps, { configPath, lockWaitTimeout }, {}),
      ).rejects.toThrow("stopped");

      expect(mocks.resolveDeployWorkspace).toHaveBeenCalledWith(
        defaultCliDeps,
        expect.objectContaining({
          deployArgs: ["deploy", "--config", expect.stringContaining("tailor.config.ts"), ...args],
        }),
      );
    },
  );

  test("preserves global environment and output options in the suggested retry", async () => {
    const workspaceError = new Error("workspace resolution stopped deploy");
    mocks.resolveDeployWorkspace.mockRejectedValue(workspaceError);
    const configPath = "src/cli/deploy/__test_fixtures__/tailor.config.ts";

    using _argv = tailorArgv([
      "-e",
      ".env.base",
      "deploy",
      "--env-file=.env.workspace",
      "--env-file-if-exists",
      ".env.local",
    ]);
    using _json = jsonMode();

    const deps = fakeCliDeps();
    await expect(
      deployFromCLI(deps, { configPath, profile: "staging" }, { verbose: true }),
    ).rejects.toBe(workspaceError);
    const envFileArgs = [
      `--env-file=${path.resolve(".env.base")}`,
      `--env-file=${path.resolve(".env.workspace")}`,
      `--env-file-if-exists=${path.resolve(".env.local")}`,
    ];
    expect(mocks.resolveDeployWorkspace).toHaveBeenCalledWith(
      deps,
      expect.objectContaining({
        deployArgs: [
          "deploy",
          "--config",
          expect.stringContaining("tailor.config.ts"),
          ...envFileArgs,
          "--profile=staging",
          "--verbose",
          "--json",
        ],
        workspaceCommandArgs: [...envFileArgs, "--profile=staging", "--verbose"],
        workspaceCommandJson: true,
      }),
    );
  });

  test("gives an API call's workspace resolution neither a rerun nor questions", async () => {
    const workspaceError = new Error("workspace resolution stopped deploy");
    mocks.resolveDeployWorkspace.mockRejectedValue(workspaceError);
    const configPath = "src/cli/deploy/__test_fixtures__/tailor.config.ts";
    using _argv = tailorArgv(["-e", ".env.base", "deploy"]);

    await expect(deploy({ configPath, profile: "staging", validate: false })).rejects.toBe(
      workspaceError,
    );
    const [, options] = mocks.resolveDeployWorkspace.mock.calls[0] as [
      unknown,
      Record<string, unknown>,
    ];
    expect(options).toMatchObject({
      deployArgs: undefined,
      workspaceCommandArgs: [`--env-file=${path.resolve(".env.base")}`, "--profile=staging"],
    });
  });

  test("evaluates a valid config only once before workspace-scoped work", async () => {
    mocks.resolveDeployWorkspace.mockResolvedValue({
      client: {},
      workspaceId: "11111111-1111-4111-8111-111111111111",
    });

    try {
      await expect(
        deploy({
          configPath: "src/cli/deploy/__test_fixtures__/single-evaluation.config.ts",
          dryRun: true,
        }),
      ).rejects.not.toThrow("Config evaluated more than once");
    } finally {
      delete (globalThis as Record<string, unknown>).__tailorSingleEvaluationConfigCount;
    }
  });

  test.each([
    { source: "nothing", evaluations: [undefined, targetWorkspace] },
    { source: "the saved selection", saved: targetWorkspace, evaluations: [targetWorkspace] },
    {
      source: "a saved selection that is not the resolved workspace",
      saved: otherWorkspace,
      evaluations: [otherWorkspace, targetWorkspace],
    },
    {
      source: "a saved selection that the config throws for",
      saved: unlistedWorkspace,
      evaluations: [unlistedWorkspace, undefined, targetWorkspace],
    },
    {
      source: "the variable over the saved selection",
      variable: targetWorkspace,
      saved: otherWorkspace,
      evaluations: [targetWorkspace],
    },
    {
      source: "nothing until it loads an env file",
      envFile: targetWorkspace,
      evaluations: [undefined],
    },
  ])("gives the config the ID that $source names", async (row) => {
    const { variable, envFile, evaluations } = row;
    using _logger = silenceLogger("warn", "log", "info");
    const { configPath, evaluatedIds } = await setUpConfigKeepingWorkspaceIds(row);
    let variableAtResolution: string | undefined = "not resolved";
    mocks.resolveDeployWorkspace.mockImplementation(async () => {
      variableAtResolution = process.env.TAILOR_PLATFORM_WORKSPACE_ID;
      return { client: { getDeployLock: async () => ({}) }, workspaceId: targetWorkspace };
    });

    await expect(
      deployFromCLI(fakeCliDeps(), { configPath, dryRun: true }, {}),
    ).rejects.toBeInstanceOf(Error);

    expect(evaluatedIds()).toEqual(evaluations);
    expect(variableAtResolution).toBe(variable ?? envFile);
    expect(process.env.TAILOR_PLATFORM_WORKSPACE_ID).toBe(variable);
    expect(getScopedWaitPoints()).toHaveLength(1);
    const idWarnings = vi
      .mocked(logger.warn)
      .mock.calls.filter(([message]) => message.includes("resolved without an 'id'"));
    expect(idWarnings).toHaveLength(1);
  });

  test("evaluates a config that throws for the workspace of the variable once", async () => {
    const { configPath, evaluatedIds } = await setUpConfigKeepingWorkspaceIds({
      variable: unlistedWorkspace,
      saved: otherWorkspace,
    });

    await expect(deployFromCLI(fakeCliDeps(), { configPath, dryRun: true }, {})).rejects.toThrow(
      "unlisted",
    );

    expect(evaluatedIds()).toEqual([unlistedWorkspace]);
  });

  test("does not require a workspace for build-only mode", async () => {
    await expect(
      deploy({ configPath: "configuration-that-does-not-exist.ts", buildOnly: true }),
    ).rejects.not.toBeUndefined();
    expect(mocks.resolveDeployWorkspace).not.toHaveBeenCalled();
  });
});
