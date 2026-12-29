import { Code, ConnectError } from "@connectrpc/connect";
import * as path from "pathe";
import { aroundEach, describe, expect, test, vi } from "vitest";
import { getErrorDiagnostics } from "#/cli/errors/error-diagnostics";
import { isCLIError } from "#/cli/errors/errors";
import { collectWarnings } from "#/cli/errors/warnings";
import { captureStderr, captureStdoutStream } from "#/cli/test-helpers/capture-output";
import { fakeCliDeps, type FakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { neverAnswers } from "#/cli/test-helpers/deadline-read";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest, testAccessToken } from "#/cli/test-helpers/platform-login";
import { tailorArgv } from "#/cli/test-helpers/process-argv";
import { deployProgressPrinter, deployWorkspacePrompts } from "./cli-deploy";
import { withDeployProgress } from "./progress";
import { withDeploySignal } from "./signal";
import {
  resolveDeployWorkspace as resolveWorkspace,
  type ResolveDeployWorkspaceOptions,
} from "./workspace";
import type { CliDeps } from "#/cli/platform/deps";
import type * as LoggerModule from "#/cli/ui/logger";
import type * as CreateWorkspaceModule from "../workspace/create";
import type { WorkspaceInfo } from "../workspace/transform";
import type { DeployProgressEvent } from "./progress-events";

const mocks = vi.hoisted(() => ({
  canPrompt: vi.fn(),
  createValidatedWorkspaceWithClient: vi.fn(),
  listWorkspacesWithClient: vi.fn(),
  loadWorkspaceContext: vi.fn(),
  saveWorkspaceContext: vi.fn(),
  select: vi.fn(),
  confirm: vi.fn(),
  text: vi.fn(),
}));

vi.mock("#/cli/ui/prompt", () => ({
  canPrompt: mocks.canPrompt,
  prompt: {
    confirm: mocks.confirm,
    select: mocks.select,
    text: mocks.text,
  },
}));

const logger = await vi.hoisted(async () => {
  const { mockCliLogger } = await import("@tailor-platform/shared/test-helpers/cli-logger");
  const actual = await vi.importActual<typeof LoggerModule>("#/cli/ui/logger");
  return mockCliLogger(actual.logger);
});

vi.mock("#/cli/ui/logger", async (importOriginal) => ({
  ...(await importOriginal<typeof LoggerModule>()),
  logger,
}));

vi.mock("../workspace/create", async (importOriginal) => ({
  ...(await importOriginal<typeof CreateWorkspaceModule>()),
  createValidatedWorkspaceWithClient: mocks.createValidatedWorkspaceWithClient,
}));

vi.mock("../workspace/list", () => ({
  listWorkspacesWithClient: mocks.listWorkspacesWithClient,
}));

vi.mock("./workspace-context", () => ({
  loadWorkspaceContext: mocks.loadWorkspaceContext,
  saveWorkspaceContext: mocks.saveWorkspaceContext,
}));

const client = mockOperatorClient({
  getWorkspace: {},
  listAvailableWorkspaceRegions: {},
  listUserOrganizations: {},
});

const workspace = (id: string, name = "example-workspace", region = "us-west"): WorkspaceInfo => ({
  id,
  name,
  region,
  createdAt: new Date("2026-07-13T00:00:00Z"),
  updatedAt: new Date("2026-07-13T00:00:00Z"),
  organizationId: "33333333-3333-4333-8333-333333333333",
  folderId: "44444444-4444-4444-8444-444444444444",
});

function resolveDeployWorkspace(deps: CliDeps, options: ResolveDeployWorkspaceOptions = {}) {
  return withDeployProgress(deployProgressPrinter({ profile: options.profile }), () =>
    resolveWorkspace(deps, {
      deployArgs: ["deploy"],
      ...options,
      prompts: mocks.canPrompt() ? deployWorkspacePrompts : undefined,
    }),
  );
}

const contextTargets = (...configPaths: string[]) =>
  configPaths.map((configPath) => ({ configPath, applicationId: `app:${configPath}` }));

describe("resolveDeployWorkspace", () => {
  let deps: FakeCliDeps;

  aroundEach(async (runTest) => {
    platformLoginForTest();
    mocks.canPrompt.mockReturnValue(false);
    deps = fakeCliDeps({ client });
    mocks.listWorkspacesWithClient.mockResolvedValue([]);
    mocks.loadWorkspaceContext.mockResolvedValue(undefined);
    client.listAvailableWorkspaceRegions.mockResolvedValue({
      regions: ["us-west", "asia-northeast"],
    });
    client.getWorkspace.mockImplementation(async (request) => ({
      workspace: {
        id: request.workspaceId,
        name: "explicit-workspace",
        region: "us-west",
        organizationId: "33333333-3333-4333-8333-333333333333",
      },
    }));
    await runTest();
  });

  test.each([false, true])(
    "reuses a workspace in the default location with saved context: %s",
    async (saved) => {
      const existing = workspace("aaaaaaaa-2222-4222-8222-aaaaaaaaaaaa");
      platformLoginForTest({
        defaults: {
          organizationId: existing.organizationId,
          folderId: existing.folderId,
        },
      });
      mocks.listWorkspacesWithClient.mockResolvedValue([existing]);
      if (saved)
        mocks.loadWorkspaceContext.mockResolvedValue({
          version: 1,
          platformUrl: "https://api.tailor.tech",
          workspaceId: existing.id,
        });

      await expect(
        resolveDeployWorkspace(deps, {
          createWorkspace: true,
          workspaceName: existing.name,
          workspaceRegion: existing.region,
        }),
      ).resolves.toEqual({ client, workspaceId: existing.id });

      expect(mocks.createValidatedWorkspaceWithClient).not.toHaveBeenCalled();
    },
  );

  test("announces the default location before confirming creation in it", async () => {
    const created = workspace("aaaaaaaa-5555-4555-8555-aaaaaaaaaaaa");
    platformLoginForTest({
      defaults: {
        organizationId: created.organizationId,
        folderId: created.folderId,
      },
    });
    mocks.canPrompt.mockReturnValue(true);
    mocks.confirm.mockResolvedValue(true);
    mocks.createValidatedWorkspaceWithClient.mockResolvedValue(created);

    await resolveDeployWorkspace(deps, {
      createWorkspace: true,
      workspaceName: created.name,
      workspaceRegion: created.region,
    });

    const announcement = `Creating the workspace in folder ${created.folderId} in organization ${created.organizationId}, the default set by \`tailor user update\`.`;
    expect(logger.info.mock.calls.filter(([message]) => message === announcement)).toHaveLength(1);
    expect(logger.info).toHaveBeenNthCalledWith(1, announcement);
    expect(logger.info).toHaveBeenCalledBefore(mocks.confirm);
  });

  test("does not announce the default location when dry-run cannot create the workspace", async () => {
    platformLoginForTest({
      defaults: {
        organizationId: "bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb",
      },
    });

    await expect(
      resolveDeployWorkspace(deps, {
        createWorkspace: true,
        workspaceName: "example-workspace",
        workspaceRegion: "us-west",
        dryRun: true,
      }),
    ).rejects.toMatchObject({ code: "WORKSPACE_CREATION_DISABLED_IN_DRY_RUN" });
    expect(logger.info).not.toHaveBeenCalledWith(
      expect.stringContaining("the default set by `tailor user update`"),
    );
  });

  test.each([Code.NotFound, Code.PermissionDenied])(
    "points a definitive creation failure (code %s) at the default location",
    async (code) => {
      platformLoginForTest({
        defaults: {
          organizationId: "bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb",
        },
      });
      const error = new ConnectError("rejected", code);
      mocks.createValidatedWorkspaceWithClient.mockRejectedValue(error);

      await expect(
        resolveDeployWorkspace(deps, {
          createWorkspace: true,
          workspaceName: "example-workspace",
          workspaceRegion: "us-west",
        }),
      ).rejects.toBe(error);
      expect(getErrorDiagnostics(error)).toMatchObject({
        suggestion: expect.stringContaining(
          "organization bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb, the default set by `tailor user update`",
        ),
        context: {
          defaultOrganizationId: "bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb",
          defaultFolderId: null,
        },
      });
    },
  );

  test("names the default location behind the create command suggested for an empty account", async () => {
    platformLoginForTest({
      defaults: {
        organizationId: "bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb",
      },
    });

    await expect(resolveDeployWorkspace(deps)).rejects.toMatchObject({
      code: "WORKSPACE_NOT_FOUND",
      suggestion: expect.stringContaining(
        "organization bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb, the default set by `tailor user update`",
      ),
      next: {
        command: "tailor",
        args: expect.arrayContaining(["--organization-id", "bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb"]),
      },
      context: {
        defaultOrganizationId: "bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb",
        defaultFolderId: null,
      },
    });
  });

  test("does not mix an explicit organization with a default folder", async () => {
    const created = workspace("aaaaaaaa-4444-4444-8444-aaaaaaaaaaaa");
    platformLoginForTest({
      defaults: {
        organizationId: created.organizationId,
        folderId: created.folderId,
      },
    });
    mocks.createValidatedWorkspaceWithClient.mockResolvedValue(created);

    await resolveDeployWorkspace(deps, {
      createWorkspace: true,
      workspaceName: created.name,
      workspaceRegion: created.region,
      organizationId: created.organizationId,
    });

    expect(mocks.createValidatedWorkspaceWithClient).toHaveBeenCalledWith(
      client,
      expect.objectContaining({ organizationId: created.organizationId, folderId: undefined }),
    );
  });

  test("does not fill a folder-only request from the default organization", async () => {
    platformLoginForTest({
      defaults: {
        organizationId: "bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb",
      },
    });

    await expect(
      resolveDeployWorkspace(deps, {
        createWorkspace: true,
        workspaceName: "example-workspace",
        workspaceRegion: "us-west",
        folderId: "cccccccc-1111-4111-8111-cccccccccccc",
      }),
    ).rejects.toMatchObject({ code: "WORKSPACE_CREATE_OPTIONS_INVALID" });
    expect(mocks.createValidatedWorkspaceWithClient).not.toHaveBeenCalled();
  });

  test("uses an explicitly configured workspace without discovery", async () => {
    const id = "11111111-1111-4111-8111-111111111111";

    await expect(resolveDeployWorkspace(deps, { workspaceId: id })).resolves.toEqual({
      client,
      workspaceId: id,
    });
    expect(mocks.listWorkspacesWithClient).not.toHaveBeenCalled();
    expect(mocks.loadWorkspaceContext).not.toHaveBeenCalled();
    expect(client.getWorkspace).toHaveBeenCalledWith({ workspaceId: id });
    expect(deps.initOperatorClient).toHaveBeenCalledWith(testAccessToken, undefined, {
      createsPlannedResources: true,
    });
    expect(mocks.saveWorkspaceContext).toHaveBeenCalledWith({
      version: 1,
      platformUrl: "https://api.tailor.tech",
      workspaceId: id,
    });
  });

  test("uses an explicit workspace with an environment token when the profile is missing", async () => {
    const id = "11111111-1111-4111-8111-111111111111";
    platformLoginForTest({ envToken: "env-token" });

    await expect(
      resolveDeployWorkspace(deps, { workspaceId: id, profile: "missing" }),
    ).resolves.toEqual({ client, workspaceId: id });
    expect(deps.initOperatorClient).toHaveBeenCalledWith("env-token", undefined, {
      createsPlannedResources: true,
    });
  });

  test("stops before any request when the profile is for another workspace than TAILOR_PLATFORM_WORKSPACE_ID", async () => {
    platformLoginForTest({
      workspaceId: "11111111-1111-4111-8111-111111111111",
      profiles: { staging: { workspaceId: "22222222-2222-4222-8222-222222222222" } },
    });

    await expect(resolveDeployWorkspace(deps, { profile: "staging" })).rejects.toMatchObject({
      code: "PROFILE_WORKSPACE_CONFLICT",
    });
    expect(deps.initOperatorClient).not.toHaveBeenCalled();
  });

  test("does not remember an explicit workspace that cannot be verified", async () => {
    const id = "19191919-1919-4919-8919-191919191919";
    client.getWorkspace.mockRejectedValue(new Error("workspace not found"));

    await expect(resolveDeployWorkspace(deps, { workspaceId: id })).rejects.toThrow(
      "workspace not found",
    );
    expect(mocks.saveWorkspaceContext).not.toHaveBeenCalled();
  });

  test.each([
    {
      response: "a NotFound error",
      mock: () => client.getWorkspace.mockRejectedValue(new ConnectError("", Code.NotFound)),
    },
    { response: "no workspace", mock: () => client.getWorkspace.mockResolvedValue({}) },
  ])(
    "points an explicit workspace ID answered with $response at the workspace list",
    async ({ mock }) => {
      const id = "19191919-1919-4919-8919-191919191919";
      mock();

      await expect(
        resolveDeployWorkspace(deps, {
          workspaceId: id,
          workspaceCommandArgs: ["--env-file", "/apps/example/.env.staging"],
        }),
      ).rejects.toMatchObject({
        name: "CLIError",
        code: "WORKSPACE_NOT_FOUND",
        suggestion: expect.stringContaining("tailor workspace list"),
        next: {
          command: "tailor",
          args: ["workspace", "list", "--env-file", "/apps/example/.env.staging", "--json"],
        },
      });
      expect(mocks.saveWorkspaceContext).not.toHaveBeenCalled();
    },
  );

  test("reuses project workspace context before account discovery", async () => {
    const id = "12121212-1212-4212-8212-121212121212";
    mocks.listWorkspacesWithClient.mockResolvedValue([workspace(id)]);
    mocks.loadWorkspaceContext.mockResolvedValue({
      version: 1,
      platformUrl: "https://api.tailor.tech",
      workspaceId: id,
      workspaceName: "example-workspace",
      workspaceRegion: "us-west",
    });

    await expect(resolveDeployWorkspace(deps)).resolves.toEqual({ client, workspaceId: id });
    expect(mocks.listWorkspacesWithClient).toHaveBeenCalledOnce();
    expect(mocks.saveWorkspaceContext).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      `Using saved workspace selection: example-workspace (us-west, org: 33333333-3333-4333-8333-333333333333, id: ${id})`,
    );
    expect(logger.info).not.toHaveBeenCalled();
  });

  test("rejects stale project context before selecting a workspace", async () => {
    mocks.loadWorkspaceContext.mockResolvedValue({
      version: 1,
      platformUrl: "https://api.tailor.tech",
      workspaceId: "14141414-1414-4414-8414-141414141414",
      workspaceName: "deleted-workspace",
      workspaceRegion: "us-west",
    });
    mocks.listWorkspacesWithClient.mockResolvedValue([
      workspace("15151515-1515-4515-8515-151515151515", "first"),
      workspace("16161616-1616-4616-8616-161616161616", "second"),
    ]);

    await expect(resolveDeployWorkspace(deps)).rejects.toMatchObject({
      name: "CLIError",
      code: "WORKSPACE_CONTEXT_STALE",
      suggestion: "Choose an available workspace with `workspaceId` / `--workspace-id`.",
    });
  });

  test("does not silently relink a stale context to the only visible workspace", async () => {
    mocks.loadWorkspaceContext.mockResolvedValue({
      version: 1,
      platformUrl: "https://api.tailor.tech",
      workspaceId: "17171717-1717-4717-8717-171717171717",
    });
    mocks.listWorkspacesWithClient.mockResolvedValue([
      workspace("18181818-1818-4818-8818-181818181818", "staging"),
    ]);

    await expect(resolveDeployWorkspace(deps)).rejects.toMatchObject({
      name: "CLIError",
      code: "WORKSPACE_CONTEXT_STALE",
    });
    expect(mocks.saveWorkspaceContext).not.toHaveBeenCalled();
  });

  test("asks before replacing a stale context interactively", async () => {
    const available = workspace("24242424-2424-4424-8424-242424242424", "staging");
    mocks.canPrompt.mockReturnValue(true);
    mocks.loadWorkspaceContext.mockResolvedValue({
      version: 1,
      platformUrl: "https://api.tailor.tech",
      workspaceId: "25252525-2525-4525-8525-252525252525",
    });
    mocks.listWorkspacesWithClient.mockResolvedValue([available]);
    mocks.select.mockResolvedValue(available.id);

    await expect(resolveDeployWorkspace(deps)).resolves.toEqual({
      client,
      workspaceId: available.id,
    });
    expect(mocks.select).toHaveBeenCalledOnce();
  });

  test("does not ignore a requested creation identity while recovering stale context", async () => {
    const available = workspace("24242424-2424-4424-8424-242424242424", "staging");
    mocks.canPrompt.mockReturnValue(true);
    mocks.loadWorkspaceContext.mockResolvedValue({
      version: 1,
      platformUrl: "https://api.tailor.tech",
      workspaceId: "25252525-2525-4525-8525-252525252525",
    });
    mocks.listWorkspacesWithClient.mockResolvedValue([available]);

    await expect(
      resolveDeployWorkspace(deps, {
        createWorkspace: true,
        workspaceName: "production",
        workspaceRegion: available.region,
        organizationId: available.organizationId,
        folderId: available.folderId,
      }),
    ).rejects.toMatchObject({ name: "CLIError", code: "WORKSPACE_CREATE_CONFLICT" });
    expect(mocks.select).not.toHaveBeenCalled();
  });

  test("allows explicit ensure to replace a stale context when no workspace remains", async () => {
    const created = workspace("28282828-2828-4828-8828-282828282828", "replacement");
    mocks.loadWorkspaceContext.mockResolvedValue({
      version: 1,
      platformUrl: "https://api.tailor.tech",
      workspaceId: "29292929-2929-4929-8929-292929292929",
    });
    mocks.createValidatedWorkspaceWithClient.mockResolvedValue(created);

    await expect(
      resolveDeployWorkspace(deps, {
        organizationId: "33333333-3333-4333-8333-333333333333",
        createWorkspace: true,
        workspaceName: created.name,
        workspaceRegion: created.region,
      }),
    ).resolves.toEqual({ client, workspaceId: created.id, created: true });
  });

  test("reuses a matching workspace for explicit ensure when project context is stale", async () => {
    const available = workspace("30303030-3030-4030-8030-303030303030", "replacement");
    mocks.loadWorkspaceContext.mockResolvedValue({
      version: 1,
      platformUrl: "https://api.tailor.tech",
      workspaceId: "31313131-3131-4131-8131-313131313131",
    });
    mocks.listWorkspacesWithClient.mockResolvedValue([available]);

    await expect(
      resolveDeployWorkspace(deps, {
        createWorkspace: true,
        workspaceName: available.name,
        workspaceRegion: available.region,
        organizationId: available.organizationId,
        folderId: available.folderId,
      }),
    ).resolves.toEqual({ client, workspaceId: available.id });
    expect(mocks.select).not.toHaveBeenCalled();
    expect(mocks.createValidatedWorkspaceWithClient).not.toHaveBeenCalled();
  });

  test("does not let an incomplete ensure silently replace a stale project context", async () => {
    mocks.loadWorkspaceContext.mockResolvedValue({
      version: 1,
      platformUrl: "https://api.tailor.tech",
      workspaceId: "32323232-3232-4232-8232-323232323232",
    });
    mocks.listWorkspacesWithClient.mockResolvedValue([
      workspace("33333333-3333-4333-8333-333333333333", "replacement"),
    ]);

    await expect(resolveDeployWorkspace(deps, { createWorkspace: true })).rejects.toMatchObject({
      name: "CLIError",
      code: "WORKSPACE_CONTEXT_STALE",
    });
    expect(mocks.saveWorkspaceContext).not.toHaveBeenCalled();
  });

  test("reports missing create options before a stale context when no workspace remains", async () => {
    mocks.loadWorkspaceContext.mockResolvedValue({
      version: 1,
      platformUrl: "https://api.tailor.tech",
      workspaceId: "32323232-3232-4232-8232-323232323232",
    });

    await expect(
      resolveDeployWorkspace(deps, { createWorkspace: true, workspaceName: "replacement" }),
    ).rejects.toMatchObject({
      name: "CLIError",
      code: "WORKSPACE_CREATE_OPTIONS_REQUIRED",
      message:
        "Creating a workspace without prompting needs `workspaceName` / `--workspace-name` and `workspaceRegion` / `--workspace-region`.",
      suggestion: "Pass `workspaceRegion` / `--workspace-region`.",
      context: { missingOptions: ["workspaceRegion"] },
    });
  });

  test("does not reuse project context that conflicts with requested creation identity", async () => {
    mocks.loadWorkspaceContext.mockResolvedValue({
      version: 1,
      platformUrl: "https://api.tailor.tech",
      workspaceId: "13131313-1313-4313-8313-131313131313",
      workspaceName: "old-workspace",
      workspaceRegion: "us-west",
    });
    mocks.listWorkspacesWithClient.mockResolvedValue([
      workspace("13131313-1313-4313-8313-131313131313", "old-workspace"),
    ]);

    await expect(
      resolveDeployWorkspace(deps, {
        organizationId: "33333333-3333-4333-8333-333333333333",
        createWorkspace: true,
        workspaceName: "new-workspace",
        workspaceRegion: "us-west",
      }),
    ).rejects.toMatchObject({ name: "CLIError", code: "WORKSPACE_CREATE_CONFLICT" });
  });

  test("rejects empty creation identity instead of reusing an existing workspace", async () => {
    const existing = workspace("34343434-3434-4434-8434-343434343434");
    mocks.listWorkspacesWithClient.mockResolvedValue([existing]);

    await expect(
      resolveDeployWorkspace(deps, {
        createWorkspace: true,
        workspaceName: "",
        workspaceRegion: existing.region,
      }),
    ).rejects.toMatchObject({ name: "CLIError", code: "WORKSPACE_CREATE_OPTIONS_INVALID" });
    expect(mocks.saveWorkspaceContext).not.toHaveBeenCalled();
  });

  test("fails non-interactively with a machine-actionable create command", async () => {
    const promise = resolveDeployWorkspace(deps, {
      deployArgs: ["deploy", "--config", "/apps/example/tailor.config.ts", "--no-validate"],
    });

    await expect(promise).rejects.toSatisfy((error: unknown) => {
      expect(isCLIError(error)).toBe(true);
      if (!isCLIError(error)) return false;
      expect(error.code).toBe("WORKSPACE_NOT_FOUND");
      expect(error.suggestion).toBe(
        "Create one during deploy by passing `createWorkspace` / `--create-workspace` with `workspaceName` / `--workspace-name` and one of the available regions as `workspaceRegion` / `--workspace-region`.",
      );
      expect(error.next).toEqual({
        command: "tailor",
        args: [
          "deploy",
          "--config",
          "/apps/example/tailor.config.ts",
          "--no-validate",
          "--create-workspace",
          "--workspace-name",
          "<name>",
          "--workspace-region",
          "<region>",
          "--organization-id",
          "<organization-id>",
        ],
      });
      expect(error.context).toEqual({ availableRegions: ["us-west", "asia-northeast"] });
      return true;
    });
    expect(mocks.createValidatedWorkspaceWithClient).not.toHaveBeenCalled();
    expect(mocks.text).not.toHaveBeenCalled();
  });

  test("creates a workspace non-interactively when fully specified", async () => {
    const created = workspace("22222222-2222-4222-8222-222222222222");
    mocks.createValidatedWorkspaceWithClient.mockResolvedValue(created);

    await expect(
      resolveDeployWorkspace(deps, {
        createWorkspace: true,
        workspaceName: "example-workspace",
        workspaceRegion: "us-west",
        organizationId: "33333333-3333-4333-8333-333333333333",
        folderId: "44444444-4444-4444-8444-444444444444",
      }),
    ).resolves.toEqual({ client, workspaceId: created.id, created: true });
    expect(mocks.createValidatedWorkspaceWithClient).toHaveBeenCalledOnce();
    expect(mocks.createValidatedWorkspaceWithClient).toHaveBeenCalledWith(client, {
      name: "example-workspace",
      region: "us-west",
      organizationId: "33333333-3333-4333-8333-333333333333",
      folderId: "44444444-4444-4444-8444-444444444444",
    });
    expect(mocks.saveWorkspaceContext).toHaveBeenCalledWith({
      version: 1,
      platformUrl: "https://api.tailor.tech",
      workspaceId: created.id,
    });
  });

  test("does not select the only workspace non-interactively", async () => {
    const only = workspace("55555555-5555-4555-8555-555555555555");
    mocks.listWorkspacesWithClient.mockResolvedValue([only]);

    await expect(resolveDeployWorkspace(deps)).rejects.toMatchObject({
      name: "CLIError",
      code: "WORKSPACE_SELECTION_REQUIRED",
      next: { command: "tailor", args: ["deploy", "--workspace-id", "<workspace-id>"] },
    });
    expect(mocks.saveWorkspaceContext).not.toHaveBeenCalled();
  });

  test.each([
    {
      input: { workspaceName: "staging", workspaceRegion: "us-west" },
      options: ["workspaceName", "workspaceRegion"],
      message:
        "`createWorkspace` / `--create-workspace` is required with `workspaceName` / `--workspace-name` and `workspaceRegion` / `--workspace-region`.",
      args: [
        "deploy",
        "--create-workspace",
        "--workspace-name",
        "staging",
        "--workspace-region",
        "us-west",
      ],
    },
    {
      input: { workspaceRegion: "us-west" },
      options: ["workspaceRegion"],
      message:
        "`createWorkspace` / `--create-workspace` is required with `workspaceRegion` / `--workspace-region`.",
      args: [
        "deploy",
        "--create-workspace",
        "--workspace-name",
        "<name>",
        "--workspace-region",
        "us-west",
      ],
    },
  ])(
    "rejects workspace creation options without --create-workspace: $options",
    async ({ input, options, message, args }) => {
      const only = workspace("54545454-5454-4454-8454-545454545454", "production");
      mocks.listWorkspacesWithClient.mockResolvedValue([only]);

      await expect(resolveDeployWorkspace(deps, input)).rejects.toMatchObject({
        name: "CLIError",
        code: "WORKSPACE_CREATE_FLAG_REQUIRED",
        message,
        suggestion:
          "Add `createWorkspace` / `--create-workspace` or remove the workspace creation options.",
        context: { options },
        next: { command: "tailor", args },
      });
      expect(mocks.saveWorkspaceContext).not.toHaveBeenCalled();
    },
  );

  test("ignores ambient creation scope when an existing workspace is explicit", async () => {
    const workspaceId = "56565656-5656-4656-8656-565656565656";

    await expect(
      resolveDeployWorkspace(deps, {
        workspaceId,
        organizationId: "57575757-5757-4757-8757-575757575757",
        folderId: "58585858-5858-4858-8858-585858585858",
      }),
    ).resolves.toEqual({ client, workspaceId });
    expect(mocks.listWorkspacesWithClient).not.toHaveBeenCalled();
    expect(client.getWorkspace).toHaveBeenCalledWith({ workspaceId });
  });

  // karaburi-ignore: a dry run must stay without saving the workspace
  test.each([{ dryRun: true }, { keepSavedSelection: true }])(
    "does not persist an explicit workspace with %o",
    async (options) => {
      const id = "19191919-1919-4919-8919-191919191919";

      await expect(resolveDeployWorkspace(deps, { workspaceId: id, ...options })).resolves.toEqual({
        client,
        workspaceId: id,
      });
      expect(mocks.saveWorkspaceContext).not.toHaveBeenCalled();
    },
  );

  test("stores independent context files beside every deployed config", async () => {
    const only = workspace("23232323-2323-4323-8323-232323232323");
    mocks.canPrompt.mockReturnValue(true);
    mocks.listWorkspacesWithClient.mockResolvedValue([only]);
    mocks.select.mockResolvedValue(only.id);

    await resolveDeployWorkspace(deps, {
      contextTargets: contextTargets("/apps/a/tailor.config.ts", "/apps/b/tailor.config.ts"),
    });

    expect(mocks.loadWorkspaceContext).toHaveBeenCalledWith(
      "https://api.tailor.tech",
      "/apps/a/tailor.config.ts",
      "app:/apps/a/tailor.config.ts",
    );
    expect(mocks.loadWorkspaceContext).toHaveBeenCalledWith(
      "https://api.tailor.tech",
      "/apps/b/tailor.config.ts",
      "app:/apps/b/tailor.config.ts",
    );
    expect(mocks.saveWorkspaceContext).toHaveBeenCalledWith(
      expect.any(Object),
      "/apps/a/tailor.config.ts",
      "app:/apps/a/tailor.config.ts",
    );
    expect(mocks.saveWorkspaceContext).toHaveBeenCalledWith(
      expect.any(Object),
      "/apps/b/tailor.config.ts",
      "app:/apps/b/tailor.config.ts",
    );
  });

  test("fills in a missing context when only some deployed configs are linked", async () => {
    const only = workspace("23232323-2323-4323-8323-232323232323");
    mocks.listWorkspacesWithClient.mockResolvedValue([only]);
    mocks.loadWorkspaceContext
      .mockResolvedValueOnce({
        version: 1,
        platformUrl: "https://api.tailor.tech",
        workspaceId: only.id,
      })
      .mockResolvedValueOnce(undefined);

    await resolveDeployWorkspace(deps, {
      contextTargets: contextTargets("/apps/a/tailor.config.ts", "/apps/b/tailor.config.ts"),
    });

    expect(mocks.saveWorkspaceContext).toHaveBeenCalledTimes(2);
  });

  test("does not merge configs linked to different workspaces non-interactively", async () => {
    mocks.loadWorkspaceContext
      .mockResolvedValueOnce({
        version: 1,
        platformUrl: "https://api.tailor.tech",
        workspaceId: "26262626-2626-4626-8626-262626262626",
      })
      .mockResolvedValueOnce({
        version: 1,
        platformUrl: "https://api.tailor.tech",
        workspaceId: "27272727-2727-4727-8727-272727272727",
      });

    await expect(
      resolveDeployWorkspace(deps, {
        contextTargets: contextTargets("/apps/a/tailor.config.ts", "/apps/b/tailor.config.ts"),
      }),
    ).rejects.toMatchObject({
      name: "CLIError",
      code: "WORKSPACE_CONTEXT_CONFLICT",
      suggestion:
        "Choose one workspace for the combined deployment with `workspaceId` / `--workspace-id`.",
    });
  });

  test("replaces conflicting stale contexts when workspace creation is fully specified", async () => {
    const created = workspace("35353535-3535-4535-8535-353535353535", "replacement");
    mocks.loadWorkspaceContext
      .mockResolvedValueOnce({
        version: 1,
        platformUrl: "https://api.tailor.tech",
        workspaceId: "36363636-3636-4636-8636-363636363636",
      })
      .mockResolvedValueOnce({
        version: 1,
        platformUrl: "https://api.tailor.tech",
        workspaceId: "37373737-3737-4737-8737-373737373737",
      });
    mocks.createValidatedWorkspaceWithClient.mockResolvedValue(created);

    await expect(
      resolveDeployWorkspace(deps, {
        organizationId: "33333333-3333-4333-8333-333333333333",
        createWorkspace: true,
        workspaceName: created.name,
        workspaceRegion: created.region,
        contextTargets: contextTargets("/apps/a/tailor.config.ts", "/apps/b/tailor.config.ts"),
      }),
    ).resolves.toEqual({ client, workspaceId: created.id, created: true });
  });

  test("prompts to select when multiple workspaces exist", async () => {
    const first = workspace("66666666-6666-4666-8666-666666666666", "first");
    const second = workspace("77777777-7777-4777-8777-777777777777", "second");
    mocks.canPrompt.mockReturnValue(true);
    mocks.listWorkspacesWithClient.mockResolvedValue([first, second]);
    mocks.select.mockResolvedValue(second.id);

    await expect(resolveDeployWorkspace(deps)).resolves.toEqual({
      client,
      workspaceId: second.id,
    });
    expect(mocks.select).toHaveBeenCalledWith({
      message: "Select a workspace",
      choices: [
        {
          name: `first (us-west, org: ${first.organizationId}, id: ${first.id})`,
          value: first.id,
        },
        {
          name: `second (us-west, org: ${second.organizationId}, id: ${second.id})`,
          value: second.id,
        },
        {
          name: "Create new workspace",
          value: "create-new-workspace",
        },
      ],
    });
  });

  test.each([
    ["one", [workspace("40404040-4040-4040-8040-404040404040", "only")]],
    [
      "multiple",
      [
        workspace("41414141-4141-4141-8141-414141414141", "first"),
        workspace("42424242-4242-4242-8242-424242424242", "second"),
      ],
    ],
  ])("offers workspace creation when %s workspace is available", async (_, workspaces) => {
    const created = workspace("43434343-4343-4343-8343-434343434343", "new-workspace");
    mocks.canPrompt.mockReturnValue(true);
    mocks.listWorkspacesWithClient.mockResolvedValue(workspaces);
    mocks.select.mockImplementation(async ({ message }: { message: string }) =>
      message === "Select a workspace" ? "create-new-workspace" : created.region,
    );
    mocks.text.mockResolvedValue(created.name);
    mocks.confirm.mockResolvedValue(true);
    mocks.createValidatedWorkspaceWithClient.mockResolvedValue(created);

    await expect(
      resolveDeployWorkspace(deps, { organizationId: "33333333-3333-4333-8333-333333333333" }),
    ).resolves.toEqual({
      client,
      workspaceId: created.id,
      created: true,
    });
    expect(mocks.select).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        message: "Select a workspace",
        choices: expect.arrayContaining([
          { name: "Create new workspace", value: "create-new-workspace" },
        ]),
      }),
    );
    expect(mocks.createValidatedWorkspaceWithClient).toHaveBeenCalledOnce();
  });

  test("does not guess among multiple workspaces non-interactively", async () => {
    mocks.listWorkspacesWithClient.mockResolvedValue([
      workspace("88888888-8888-4888-8888-888888888888", "first"),
      workspace("99999999-9999-4999-8999-999999999999", "second"),
    ]);

    await expect(resolveDeployWorkspace(deps, { createWorkspace: true })).rejects.toMatchObject({
      name: "CLIError",
      code: "WORKSPACE_SELECTION_REQUIRED",
      next: {
        command: "tailor",
        args: ["deploy", "--workspace-id", "<workspace-id>"],
      },
    });
    expect(mocks.createValidatedWorkspaceWithClient).not.toHaveBeenCalled();
  });

  test("asks for an organization during interactive creation when none is resolved", async () => {
    const organizationId = "abababab-abab-4bab-8bab-abababababab";
    const created = workspace("acacacac-acac-4cac-8cac-acacacacacac", "new-workspace");
    mocks.canPrompt.mockReturnValue(true);
    client.listUserOrganizations.mockResolvedValue({
      userOrganizations: [{ organizationId, organizationName: "Acme" }],
    });
    mocks.select.mockImplementation(async ({ message }: { message: string }) =>
      message === "Organization" ? organizationId : "us-west",
    );
    mocks.text.mockResolvedValue("new-workspace");
    mocks.confirm.mockResolvedValue(true);
    mocks.createValidatedWorkspaceWithClient.mockResolvedValue(created);

    await expect(resolveDeployWorkspace(deps)).resolves.toEqual({
      client,
      workspaceId: created.id,
      created: true,
    });
    expect(mocks.select).toHaveBeenCalledWith({
      message: "Organization",
      choices: [{ name: `Acme (${organizationId})`, value: organizationId }],
    });
    expect(mocks.createValidatedWorkspaceWithClient).toHaveBeenCalledWith(
      client,
      expect.objectContaining({ organizationId }),
    );
  });

  test("asks for the organization before reusing a workspace on an interactive creation retry", async () => {
    const existing = { ...workspace("adadadad-adad-4dad-8dad-adadadadadad"), folderId: undefined };
    mocks.canPrompt.mockReturnValue(true);
    mocks.listWorkspacesWithClient.mockResolvedValue([existing]);
    client.listUserOrganizations.mockResolvedValue({
      userOrganizations: [{ organizationId: existing.organizationId, organizationName: "Acme" }],
    });
    mocks.select.mockResolvedValue(existing.organizationId);

    await expect(
      resolveDeployWorkspace(deps, {
        createWorkspace: true,
        workspaceName: existing.name,
        workspaceRegion: existing.region,
      }),
    ).resolves.toEqual({ client, workspaceId: existing.id });
    expect(mocks.createValidatedWorkspaceWithClient).not.toHaveBeenCalled();
  });

  test("rejects an interactive dry-run creation without an organization like a non-interactive one", async () => {
    mocks.canPrompt.mockReturnValue(true);

    await expect(
      resolveDeployWorkspace(deps, {
        dryRun: true,
        createWorkspace: true,
        workspaceName: "example-workspace",
        workspaceRegion: "us-west",
      }),
    ).rejects.toMatchObject({
      name: "CLIError",
      code: "WORKSPACE_CREATE_OPTIONS_INVALID",
      next: {
        command: "tailor",
        args: expect.arrayContaining(["--organization-id", "<organization-id>"]),
      },
    });
    expect(client.listUserOrganizations).not.toHaveBeenCalled();
  });

  test("stops interactive creation when the user belongs to no organization", async () => {
    mocks.canPrompt.mockReturnValue(true);
    client.listUserOrganizations.mockResolvedValue({ userOrganizations: [] });

    await expect(resolveDeployWorkspace(deps)).rejects.toMatchObject({
      name: "CLIError",
      code: "WORKSPACE_ORGANIZATION_REQUIRED",
    });
    expect(mocks.createValidatedWorkspaceWithClient).not.toHaveBeenCalled();
  });

  test("guides interactive workspace creation", async () => {
    const created = workspace("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "new-workspace");
    mocks.canPrompt.mockReturnValue(true);
    mocks.text.mockResolvedValue("new-workspace");
    mocks.select.mockResolvedValue("asia-northeast");
    mocks.confirm.mockResolvedValue(true);
    mocks.createValidatedWorkspaceWithClient.mockResolvedValue(created);

    await expect(
      resolveDeployWorkspace(deps, { organizationId: "33333333-3333-4333-8333-333333333333" }),
    ).resolves.toEqual({
      client,
      workspaceId: created.id,
      created: true,
    });
    expect(mocks.text).toHaveBeenCalledWith({
      message: "Workspace name",
      default: expect.any(String),
      validate: expect.any(Function),
    });
    expect(mocks.select).toHaveBeenCalledWith({
      message: "Workspace region",
      choices: [
        { name: "us-west", value: "us-west" },
        { name: "asia-northeast", value: "asia-northeast" },
      ],
    });
    expect(mocks.confirm).toHaveBeenCalledWith({
      message:
        'Create workspace "new-workspace" in asia-northeast (organization: 33333333-3333-4333-8333-333333333333)?',
      default: true,
    });
    expect(logger.info).toHaveBeenCalledWith(
      `Reuse this workspace by running \`tailor deploy --workspace-id=${created.id}\``,
    );
    expect(logger.info).toHaveBeenCalledWith(`Or set TAILOR_PLATFORM_WORKSPACE_ID=${created.id}.`);
  });

  test("rejects an explicitly empty partial creation identity with a stable error", async () => {
    mocks.canPrompt.mockReturnValue(true);

    await expect(
      resolveDeployWorkspace(deps, { createWorkspace: true, workspaceName: "" }),
    ).rejects.toMatchObject({
      name: "CLIError",
      code: "WORKSPACE_CREATE_OPTIONS_INVALID",
    });
    expect(mocks.select).not.toHaveBeenCalled();
  });

  test("shows the organization and folder in workspace creation confirmation", async () => {
    const created = workspace("abababab-abab-4bab-8bab-abababababab", "new-workspace");
    mocks.canPrompt.mockReturnValue(true);
    mocks.confirm.mockResolvedValue(true);
    mocks.createValidatedWorkspaceWithClient.mockResolvedValue(created);

    await resolveDeployWorkspace(deps, {
      createWorkspace: true,
      workspaceName: created.name,
      workspaceRegion: created.region,
      organizationId: created.organizationId,
      folderId: created.folderId,
    });

    expect(mocks.confirm).toHaveBeenCalledWith({
      message: `Create workspace "${created.name}" in ${created.region} (organization: ${created.organizationId}, folder: ${created.folderId})?`,
      default: true,
    });
  });

  test.each([
    { options: { workspaceName: "example-workspace" }, missingOptions: ["workspaceRegion"] },
    {
      options: { organizationId: "33333333-3333-4333-8333-333333333333" },
      missingOptions: ["workspaceName", "workspaceRegion"],
    },
  ])(
    "requires all creation arguments in non-interactive mode: $missingOptions",
    async ({ options, missingOptions }) => {
      await expect(
        resolveDeployWorkspace(deps, { createWorkspace: true, ...options }),
      ).rejects.toMatchObject({
        name: "CLIError",
        code: "WORKSPACE_CREATE_OPTIONS_REQUIRED",
        context: { missingOptions },
      });
      expect(mocks.createValidatedWorkspaceWithClient).not.toHaveBeenCalled();
    },
  );

  test("never creates a workspace during dry-run", async () => {
    mocks.canPrompt.mockReturnValue(true);

    await expect(
      resolveDeployWorkspace(deps, {
        organizationId: "33333333-3333-4333-8333-333333333333",
        dryRun: true,
        createWorkspace: true,
        workspaceName: "example-workspace",
        workspaceRegion: "us-west",
      }),
    ).rejects.toMatchObject({
      name: "CLIError",
      code: "WORKSPACE_CREATION_DISABLED_IN_DRY_RUN",
    });
    expect(mocks.createValidatedWorkspaceWithClient).not.toHaveBeenCalled();
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.saveWorkspaceContext).not.toHaveBeenCalled();
  });

  test("rejects invalid creation options before the create RPC", async () => {
    await expect(
      resolveDeployWorkspace(deps, {
        createWorkspace: true,
        workspaceName: "example-workspace",
        workspaceRegion: "us-west",
        organizationId: "not-a-uuid",
      }),
    ).rejects.toMatchObject({
      name: "CLIError",
      code: "WORKSPACE_CREATE_OPTIONS_INVALID",
    });
    expect(mocks.createValidatedWorkspaceWithClient).not.toHaveBeenCalled();
  });

  test("rejects a folder without an organization before the create RPC", async () => {
    await expect(
      resolveDeployWorkspace(deps, {
        createWorkspace: true,
        workspaceName: "example-workspace",
        workspaceRegion: "us-west",
        folderId: "44444444-4444-4444-8444-444444444444",
      }),
    ).rejects.toMatchObject({
      name: "CLIError",
      code: "WORKSPACE_CREATE_OPTIONS_INVALID",
      details: "A folder ID requires an organization ID.",
    });
    expect(mocks.createValidatedWorkspaceWithClient).not.toHaveBeenCalled();
  });

  test("rejects an invalid region before resolving an existing workspace", async () => {
    mocks.listWorkspacesWithClient.mockResolvedValue([
      workspace("56565656-5656-4656-8656-565656565656"),
    ]);

    await expect(
      resolveDeployWorkspace(deps, {
        createWorkspace: true,
        workspaceName: "example-workspace",
        workspaceRegion: "not-a-region",
      }),
    ).rejects.toMatchObject({
      name: "CLIError",
      code: "WORKSPACE_CREATE_OPTIONS_INVALID",
    });
    expect(mocks.saveWorkspaceContext).not.toHaveBeenCalled();
  });

  test("rejects invalid creation options before asking for confirmation", async () => {
    mocks.canPrompt.mockReturnValue(true);

    await expect(
      resolveDeployWorkspace(deps, {
        createWorkspace: true,
        workspaceName: "Invalid_Name",
        workspaceRegion: "not-a-region",
      }),
    ).rejects.toMatchObject({ name: "CLIError", code: "WORKSPACE_CREATE_OPTIONS_INVALID" });
    expect(mocks.confirm).not.toHaveBeenCalled();
  });

  test("reuses a matching workspace on a retry", async () => {
    const existing = workspace("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
    mocks.listWorkspacesWithClient.mockResolvedValue([existing]);
    client.listAvailableWorkspaceRegions.mockRejectedValue(new Error("region API unavailable"));

    await expect(
      resolveDeployWorkspace(deps, {
        createWorkspace: true,
        workspaceName: "example-workspace",
        workspaceRegion: "us-west",
        organizationId: existing.organizationId,
        folderId: existing.folderId,
      }),
    ).resolves.toEqual({ client, workspaceId: existing.id });
    expect(mocks.createValidatedWorkspaceWithClient).not.toHaveBeenCalled();
    expect(client.listAvailableWorkspaceRegions).not.toHaveBeenCalled();
  });

  test("does not reuse a workspace from another requested organization", async () => {
    const existing = workspace("20202020-2020-4020-8020-202020202020");
    mocks.listWorkspacesWithClient.mockResolvedValue([existing]);

    await expect(
      resolveDeployWorkspace(deps, {
        createWorkspace: true,
        workspaceName: existing.name,
        workspaceRegion: existing.region,
        organizationId: "21212121-2121-4121-8121-212121212121",
        workspaceCommandArgs: ["--env-file", "/apps/example/.env.staging"],
        workspaceCommandJson: true,
      }),
    ).rejects.toMatchObject({
      name: "CLIError",
      code: "WORKSPACE_CREATE_CONFLICT",
      next: {
        command: "tailor",
        args: [
          "workspace",
          "create",
          "--env-file",
          "/apps/example/.env.staging",
          "--json",
          "--name",
          existing.name,
          "--region",
          existing.region,
          "--organization-id",
          "21212121-2121-4121-8121-212121212121",
        ],
      },
    });
  });

  test("rejects a creation request without an organization before the create RPC", async () => {
    await expect(
      resolveDeployWorkspace(deps, {
        createWorkspace: true,
        workspaceName: "example-workspace",
        workspaceRegion: "us-west",
      }),
    ).rejects.toMatchObject({
      name: "CLIError",
      code: "WORKSPACE_CREATE_OPTIONS_INVALID",
      details: "A workspace must be created in an organization.",
    });
    expect(mocks.createValidatedWorkspaceWithClient).not.toHaveBeenCalled();
  });

  test("continues with the created workspace when project context cannot be saved", async () => {
    const created = workspace("22222222-3333-4333-8333-222222222222");
    mocks.createValidatedWorkspaceWithClient.mockResolvedValue(created);
    mocks.saveWorkspaceContext.mockRejectedValue(new Error("read-only filesystem"));

    await expect(
      resolveDeployWorkspace(deps, {
        organizationId: "33333333-3333-4333-8333-333333333333",
        createWorkspace: true,
        workspaceName: created.name,
        workspaceRegion: created.region,
      }),
    ).resolves.toEqual({ client, workspaceId: created.id, created: true });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        `Pass ${created.id} as \`workspaceId\` / \`--workspace-id\` on later runs.`,
      ),
    );
  });

  test("stops when a multi-config workspace selection is only partially saved", async () => {
    const available = workspace("f2f2f2f2-f2f2-42f2-82f2-f2f2f2f2f2f2");
    mocks.canPrompt.mockReturnValue(true);
    mocks.listWorkspacesWithClient.mockResolvedValue([available]);
    mocks.select.mockResolvedValue(available.id);
    mocks.saveWorkspaceContext
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("read-only filesystem"));

    await expect(
      resolveDeployWorkspace(deps, {
        contextTargets: contextTargets("/apps/a/tailor.config.ts", "/apps/b/tailor.config.ts"),
      }),
    ).rejects.toMatchObject({
      name: "CLIError",
      code: "WORKSPACE_CONTEXT_SAVE_FAILED",
    });
  });

  test("keeps the deploy's env files once in the rerun suggested when saving the selection fails", async () => {
    const available = workspace("f2f2f2f2-f2f2-42f2-82f2-f2f2f2f2f2f2");
    mocks.canPrompt.mockReturnValue(true);
    mocks.listWorkspacesWithClient.mockResolvedValue([available]);
    mocks.select.mockResolvedValue(available.id);
    mocks.saveWorkspaceContext
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("read-only filesystem"));
    using _argv = tailorArgv(["-e", ".env", "deploy"]);
    const envFileArg = `--env-file=${path.resolve(".env")}`;

    await expect(
      resolveDeployWorkspace(deps, {
        contextTargets: contextTargets("/apps/a/tailor.config.ts", "/apps/b/tailor.config.ts"),
        deployArgs: ["deploy", envFileArg],
      }),
    ).rejects.toMatchObject({
      code: "WORKSPACE_CONTEXT_SAVE_FAILED",
      next: { command: "tailor", args: ["deploy", envFileArg, `--workspace-id=${available.id}`] },
    });
  });

  test("warns and goes on with an explicit multi-config deployment when context saving is partial", async () => {
    const id = "38383838-3838-4838-8838-383838383838";
    mocks.saveWorkspaceContext
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("read-only filesystem"));

    const { value, warnings } = await collectWarnings(() =>
      resolveDeployWorkspace(deps, {
        workspaceId: id,
        contextTargets: contextTargets("/apps/a/tailor.config.ts", "/apps/b/tailor.config.ts"),
      }),
    );

    expect(value).toEqual({ client, workspaceId: id });
    expect(warnings).toEqual([
      {
        type: "workspaceSelectionNotSaved",
        message: `Could not save the project workspace selection (read-only filesystem). Pass ${id} as \`workspaceId\` / \`--workspace-id\` on later runs.`,
        context: {
          workspaceId: id,
          configPaths: ["/apps/a/tailor.config.ts", "/apps/b/tailor.config.ts"],
          error: "read-only filesystem",
        },
      },
    ]);
    expect(vi.mocked(logger.warn).mock.calls).toEqual([[warnings[0]?.message]]);
  });

  test("treats duplicate config paths as one context save target", async () => {
    const available = workspace("39393939-3939-4939-8939-393939393939");
    mocks.canPrompt.mockReturnValue(true);
    mocks.listWorkspacesWithClient.mockResolvedValue([available]);
    mocks.select.mockResolvedValue(available.id);
    mocks.saveWorkspaceContext.mockRejectedValue(new Error("read-only filesystem"));

    await expect(
      resolveDeployWorkspace(deps, {
        contextTargets: contextTargets("/apps/a/tailor.config.ts", "/apps/a/tailor.config.ts"),
      }),
    ).resolves.toEqual({ client, workspaceId: available.id });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(available.id));
  });

  test("surfaces an ambiguous creation failure without retrying", async () => {
    mocks.createValidatedWorkspaceWithClient.mockRejectedValue(new Error("connection reset"));

    await expect(
      resolveDeployWorkspace(deps, {
        organizationId: "33333333-3333-4333-8333-333333333333",
        createWorkspace: true,
        workspaceName: "example-workspace",
        workspaceRegion: "us-west",
        workspaceCommandArgs: ["--env-file", "/apps/example/.env.staging"],
      }),
    ).rejects.toMatchObject({
      name: "CLIError",
      code: "WORKSPACE_CREATION_FAILED",
      next: {
        command: "tailor",
        args: ["workspace", "list", "--env-file", "/apps/example/.env.staging", "--json"],
      },
    });
    expect(mocks.createValidatedWorkspaceWithClient).toHaveBeenCalledOnce();
  });

  test("preserves definitive Connect RPC creation errors", async () => {
    const error = new ConnectError("permission denied", Code.PermissionDenied);
    mocks.createValidatedWorkspaceWithClient.mockRejectedValue(error);

    await expect(
      resolveDeployWorkspace(deps, {
        organizationId: "33333333-3333-4333-8333-333333333333",
        createWorkspace: true,
        workspaceName: "example-workspace",
        workspaceRegion: "us-west",
      }),
    ).rejects.toBe(error);
  });

  test("does not remove option values that resemble the JSON flag", async () => {
    mocks.createValidatedWorkspaceWithClient.mockRejectedValue(new Error("connection reset"));

    await expect(
      resolveDeployWorkspace(deps, {
        organizationId: "33333333-3333-4333-8333-333333333333",
        createWorkspace: true,
        workspaceName: "example-workspace",
        workspaceRegion: "us-west",
        workspaceCommandArgs: ["--profile=--json"],
        workspaceCommandJson: true,
      }),
    ).rejects.toMatchObject({
      next: {
        command: "tailor",
        args: ["workspace", "list", "--profile=--json", "--json"],
      },
    });
  });
});

describe("resolveDeployWorkspace without the CLI's prompts", () => {
  const existing = workspace("aaaaaaaa-0000-4000-8000-aaaaaaaaaaaa");
  let deps: FakeCliDeps;
  aroundEach(async (runTest) => {
    platformLoginForTest();
    deps = fakeCliDeps({ client });
    mocks.listWorkspacesWithClient.mockResolvedValue([]);
    mocks.loadWorkspaceContext.mockResolvedValue(undefined);
    client.listAvailableWorkspaceRegions.mockResolvedValue({ regions: ["us-west"] });
    await runTest();
  });

  test("requires an explicit workspace among several without asking", async () => {
    mocks.listWorkspacesWithClient.mockResolvedValue([
      existing,
      workspace("bbbbbbbb-0000-4000-8000-bbbbbbbbbbbb", "other-workspace"),
    ]);

    const error = await resolveWorkspace(deps).catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      code: "WORKSPACE_SELECTION_REQUIRED",
      suggestion: "Pass `workspaceId` / `--workspace-id` or set TAILOR_PLATFORM_WORKSPACE_ID.",
    });
    expect(Reflect.get(error as object, "next")).toBeUndefined();
  });

  test("reports the workspace it uses and how, printing nothing", async () => {
    using stderr = captureStderr();
    using stdout = captureStdoutStream();
    const events: DeployProgressEvent[] = [];
    mocks.listWorkspacesWithClient.mockResolvedValue([existing]);
    mocks.loadWorkspaceContext.mockResolvedValue({
      version: 1,
      platformUrl: "https://api.tailor.tech",
      workspaceId: existing.id,
    });

    await withDeployProgress(
      (event) => events.push(event),
      () => resolveWorkspace(deps),
    );

    expect(events).toEqual([
      {
        type: "workspaceResolved",
        selection: "saved",
        workspace: {
          id: existing.id,
          name: existing.name,
          region: existing.region,
          organizationId: existing.organizationId,
          folderId: existing.folderId,
        },
      },
    ]);
    expect(stdout.output).toBe("");
    expect(stderr.output).toBe("");
  });

  test("creates a workspace in the user's default location, reporting the location and the workspace, printing nothing", async () => {
    using stderr = captureStderr();
    using stdout = captureStdoutStream();
    const events: DeployProgressEvent[] = [];
    const created = workspace("cccccccc-0000-4000-8000-cccccccccccc", "new-workspace");
    platformLoginForTest({
      defaults: { organizationId: created.organizationId, folderId: created.folderId },
    });
    mocks.createValidatedWorkspaceWithClient.mockResolvedValue(created);

    await expect(
      withDeployProgress(
        (event) => events.push(event),
        () =>
          resolveWorkspace(deps, {
            createWorkspace: true,
            workspaceName: created.name,
            workspaceRegion: created.region,
          }),
      ),
    ).resolves.toEqual({ client, workspaceId: created.id, created: true });

    expect(mocks.createValidatedWorkspaceWithClient).toHaveBeenCalledWith(
      client,
      expect.objectContaining({
        organizationId: created.organizationId,
        folderId: created.folderId,
      }),
    );
    expect(events.map(({ type }) => type)).toEqual([
      "workspaceDefaultsApplied",
      "workspaceResolved",
    ]);
    expect(events).toContainEqual(
      expect.objectContaining({ type: "workspaceResolved", selection: "created" }),
    );
    expect(stdout.output).toBe("");
    expect(stderr.output).toBe("");
  });
});

describe("resolveDeployWorkspace under a deploy's signal", () => {
  test("rejects with the signal's reason when it aborts while the workspace is read", async () => {
    platformLoginForTest();
    const controller = new AbortController();
    const sent = Promise.withResolvers<void>();
    const reader = mockOperatorClient({
      getWorkspace: (_request, options) => {
        sent.resolve();
        return neverAnswers(options?.signal);
      },
    });

    const resolving = withDeploySignal(controller.signal, () =>
      resolveDeployWorkspace(fakeCliDeps({ client: reader }), {
        workspaceId: "aaaaaaaa-2222-4222-8222-aaaaaaaaaaaa",
      }),
    );
    await sent.promise;
    controller.abort("stopped");

    await expect(resolving).rejects.toBe("stopped");
  });
});
