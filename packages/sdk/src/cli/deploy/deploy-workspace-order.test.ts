import * as fs from "node:fs";
import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { describe, expect, onTestFinished, test, vi } from "vitest";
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

const targetWorkspace = "44444444-4444-4444-8444-444444444444";

// Has no id, which CI must allow and each resolution of the app id warns about.
const configKeepingWorkspaceIds = `
import { createWaitPoint, defineConfig } from "@tailor-platform/sdk";
(globalThis.__tailorConfigWorkspaceIds ??= []).push(process.env.TAILOR_PLATFORM_WORKSPACE_ID);
createWaitPoint("target-workspace");
export default defineConfig({ name: "target-workspace" });
`;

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
    { workspace: "it resolves", variable: undefined, evaluations: [undefined, targetWorkspace] },
    { workspace: "the variable names", variable: targetWorkspace, evaluations: [targetWorkspace] },
  ])("gives the config the ID of the workspace $workspace", async ({ variable, evaluations }) => {
    using _logger = silenceLogger("warn", "log", "info");
    vi.stubEnv("TAILOR_PLATFORM_WORKSPACE_ID", variable);
    vi.stubEnv("TAILOR_CI_ALLOW_ID_INJECTION", "true");
    const state = globalThis as { __tailorConfigWorkspaceIds?: (string | undefined)[] };
    onTestFinished(() => {
      vi.unstubAllEnvs();
      delete state.__tailorConfigWorkspaceIds;
    });
    mocks.resolveDeployWorkspace.mockResolvedValue({
      client: { getDeployLock: async () => ({}) },
      workspaceId: targetWorkspace,
    });
    const dir = tempDirForTest("target-workspace-", {
      parent: path.join(import.meta.dirname, "__test_fixtures__"),
    });
    const configPath = path.join(dir, "tailor.config.ts");
    fs.writeFileSync(configPath, configKeepingWorkspaceIds);

    await expect(
      deployFromCLI(fakeCliDeps(), { configPath, dryRun: true }, {}),
    ).rejects.toBeInstanceOf(Error);

    expect(state.__tailorConfigWorkspaceIds).toEqual(evaluations);
    expect(process.env.TAILOR_PLATFORM_WORKSPACE_ID).toBe(variable);
    expect(getScopedWaitPoints()).toHaveLength(1);
    const idWarnings = vi
      .mocked(logger.warn)
      .mock.calls.filter(([message]) => message.includes("resolved without an 'id'"));
    expect(idWarnings).toHaveLength(1);
  });

  test("does not require a workspace for build-only mode", async () => {
    await expect(
      deploy({ configPath: "configuration-that-does-not-exist.ts", buildOnly: true }),
    ).rejects.not.toBeUndefined();
    expect(mocks.resolveDeployWorkspace).not.toHaveBeenCalled();
  });
});
