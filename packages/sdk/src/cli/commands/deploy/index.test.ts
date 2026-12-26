import * as fs from "node:fs";
import * as path from "node:path";
import { runCommand } from "@politty/zod";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import { describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { commonArgs } from "#/cli/args/args";
import { deployCommand } from "#/cli/commands/deploy/index";
import { fakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { runCliCommand } from "#/cli/test-helpers/run-cli-command";

const mocks = vi.hoisted(() => ({
  deployFromCLI: vi.fn(),
  printDeployResult: vi.fn(),
  initTelemetry: vi.fn(),
}));

vi.mock("#/cli/deploy/cli-deploy", () => ({
  deployFromCLI: mocks.deployFromCLI,
  printDeployResult: mocks.printDeployResult,
}));
vi.mock("#/cli/telemetry/index", () => ({ initTelemetry: mocks.initTelemetry }));

const deps = fakeCliDeps();

describe("deployCommand", () => {
  test.each([
    {
      name: "organization and folder",
      args: [],
      organizationId: "11111111-1111-4111-8111-111111111111",
    },
    {
      name: "organization overridden by a flag",
      args: ["--organization-id", "33333333-3333-4333-8333-333333333333"],
      organizationId: "33333333-3333-4333-8333-333333333333",
    },
  ])("forwards $name loaded from an env file", async ({ args, organizationId }) => {
    using tmp = tempDir("tailor-deploy-location-");
    const dir = tmp.dir;
    const envFile = path.join(dir, ".env");
    vi.stubEnv("TAILOR_PLATFORM_ORGANIZATION_ID", undefined);
    vi.stubEnv("TAILOR_PLATFORM_FOLDER_ID", undefined);
    fs.writeFileSync(
      envFile,
      "TAILOR_PLATFORM_ORGANIZATION_ID=11111111-1111-4111-8111-111111111111\nTAILOR_PLATFORM_FOLDER_ID=22222222-2222-4222-8222-222222222222\n",
    );
    try {
      const result = await runCliCommand(
        deployCommand,
        ["--create-workspace", "--env-file", envFile, ...args],
        { deps },
      );

      expect(result.success).toBe(true);
      expect(mocks.deployFromCLI).toHaveBeenCalledWith(
        deps,
        expect.objectContaining({
          organizationId,
          folderId: "22222222-2222-4222-8222-222222222222",
        }),
        expect.any(Object),
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test("forwards workspace creation options", async () => {
    await runCommand(
      deployCommand,
      [
        "--create-workspace",
        "--workspace-name",
        "example-workspace",
        "--workspace-region",
        "us-west",
        "--organization-id",
        "11111111-1111-4111-8111-111111111111",
        "--folder-id",
        "22222222-2222-4222-8222-222222222222",
      ],
      { deps },
    );

    expect(mocks.deployFromCLI).toHaveBeenCalledWith(
      deps,
      expect.objectContaining({
        createWorkspace: true,
        workspaceName: "example-workspace",
        workspaceRegion: "us-west",
        organizationId: "11111111-1111-4111-8111-111111111111",
        folderId: "22222222-2222-4222-8222-222222222222",
      }),
      expect.any(Object),
    );
  });

  test("forwards how long to wait for the deploy lock", async () => {
    await runCommand(deployCommand, ["--lock-wait-timeout", "5m"], { deps });

    expect(mocks.deployFromCLI).toHaveBeenCalledWith(
      deps,
      expect.objectContaining({ lockWaitTimeout: 300_000 }),
      expect.any(Object),
    );
  });

  test.each([
    {
      name: "reads comma-separated config paths from TAILOR_CONFIG_PATH",
      env: { TAILOR_CONFIG_PATH: "a/tailor.config.ts,b/tailor.config.ts" },
      args: [],
      configPath: ["a/tailor.config.ts", "b/tailor.config.ts"],
    },
    {
      name: "prefers comma-separated --config paths over TAILOR_CONFIG_PATH",
      env: { TAILOR_CONFIG_PATH: "env/tailor.config.ts" },
      args: ["--config", "flag/a/tailor.config.ts,flag/b/tailor.config.ts"],
      configPath: ["flag/a/tailor.config.ts", "flag/b/tailor.config.ts"],
    },
    {
      name: "leaves the config path to the default lookup when TAILOR_CONFIG_PATH is empty",
      env: { TAILOR_CONFIG_PATH: "" },
      args: [],
      configPath: undefined,
    },
    {
      name: "ignores TAILOR_PLATFORM_SDK_CONFIG_PATH",
      env: { TAILOR_PLATFORM_SDK_CONFIG_PATH: "old/tailor.config.ts" },
      args: [],
      configPath: undefined,
    },
  ])("$name", async ({ env, args, configPath }) => {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    try {
      await runCommand(deployCommand, args, { deps });

      expect(mocks.deployFromCLI).toHaveBeenCalledWith(
        deps,
        expect.objectContaining({ configPath }),
        expect.any(Object),
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test("reads TAILOR_CONFIG_PATH loaded from an env file", async () => {
    using tmp = tempDir("tailor-deploy-config-");
    const dir = tmp.dir;
    const envFile = path.join(dir, ".env");
    vi.stubEnv("TAILOR_CONFIG_PATH", undefined);
    fs.writeFileSync(envFile, "TAILOR_CONFIG_PATH=env-file/tailor.config.ts\n");
    try {
      await runCliCommand(deployCommand, ["--env-file", envFile], { deps });

      expect(mocks.deployFromCLI).toHaveBeenCalledWith(
        deps,
        expect.objectContaining({ configPath: ["env-file/tailor.config.ts"] }),
        expect.any(Object),
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test.each([
    { args: [], options: { validate: true, cache: true, schemaCheck: true } },
    {
      args: ["--no-validate", "--no-cache", "--no-schema-check"],
      options: { validate: false, cache: false, schemaCheck: false },
    },
  ])("maps $args to the deploy options $options", async ({ args, options }) => {
    await runCommand(deployCommand, args, { deps });

    expect(mocks.deployFromCLI).toHaveBeenCalledWith(
      deps,
      expect.objectContaining(options),
      expect.any(Object),
    );
  });

  test("does not treat --yes as workspace creation consent", async () => {
    await runCommand(deployCommand, ["--yes"], { deps });

    expect(mocks.deployFromCLI).toHaveBeenCalledWith(
      deps,
      expect.objectContaining({ yes: true, createWorkspace: undefined }),
      expect.any(Object),
    );
  });

  test("forwards the output options needed to reproduce deploy", async () => {
    await runCommand(deployCommand, ["--verbose", "--json"], {
      // strip unknown keys
      globalArgs: z.object(commonArgs),
      deps,
    });

    const cliContext = { verbose: true };
    expect(mocks.deployFromCLI).toHaveBeenCalledWith(
      deps,
      expect.not.objectContaining(cliContext),
      cliContext,
    );
  });

  test.each([
    { status: "applied", summary: {}, workspaceId: "ws", changes: [] },
    { status: "dryRun", summary: {}, changes: [] },
  ])("passes a $status result to printDeployResult", async (result) => {
    mocks.deployFromCLI.mockResolvedValueOnce(result);

    await runCommand(deployCommand, [], { deps });

    expect(mocks.printDeployResult).toHaveBeenCalledExactlyOnceWith(result);
  });
});
