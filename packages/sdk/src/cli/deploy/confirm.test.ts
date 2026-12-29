import { aroundEach, describe, expect, test, vi } from "vitest";
import {
  confirmMissingDependentApps,
  confirmMigrationCheckpointRepairs,
  confirmOwnerConflict,
  confirmUnmanagedResources,
  confirmWorkspaceTakeover,
  type MissingDependentApp,
  type OwnerConflict,
  type TakeoverConfirmation,
} from "./confirm";
import type * as LoggerModule from "#/cli/ui/logger";
import type { prompt as promptModule } from "#/cli/ui/prompt";

const logger = await vi.hoisted(async () => {
  const { mockCliLogger } = await import("@tailor-platform/shared/test-helpers/cli-logger");
  const actual = await vi.importActual<typeof LoggerModule>("#/cli/ui/logger");
  return mockCliLogger(actual.logger);
});

vi.mock("#/cli/ui/logger", async (importOriginal) => ({
  ...(await importOriginal<typeof LoggerModule>()),
  logger,
  styles: {
    bold: (s: string) => s,
    info: (s: string) => s,
    success: (s: string) => s,
    warning: (s: string) => s,
    error: (s: string) => s,
    dim: (s: string) => s,
  },
}));

vi.mock("#/cli/ui/prompt", () => ({
  prompt: {
    confirm: vi.fn().mockResolvedValue(true),
  },
}));

describe("confirmOwnerConflict", () => {
  let prompt: typeof promptModule;

  aroundEach(async (runTest) => {
    ({ prompt } = await import("#/cli/ui/prompt"));
    await runTest();
    vi.restoreAllMocks();
  });

  test("returns immediately when conflicts is empty", async () => {
    await confirmOwnerConflict([], "my-app", "prompt");
    expect(prompt.confirm).not.toHaveBeenCalled();
  });

  test("leaves out the renaming hint when the resources belong to several applications", async () => {
    const conflicts: OwnerConflict[] = ["old-app", "other-app"].map((currentOwner) => ({
      resourceType: "executor",
      resourceLabel: "Executor",
      resourceName: `ex-${currentOwner}`,
      currentOwner,
    }));
    await confirmOwnerConflict(conflicts, "new-app", "prompt");

    expect(prompt.confirm).toHaveBeenCalledExactlyOnceWith({
      message: 'Update these resources to be managed by "new-app"?',
      default: false,
    });
  });

  test("prompts twice when both scenarios are present", async () => {
    const conflicts: OwnerConflict[] = [
      {
        resourceType: "executor",
        resourceLabel: "Executor",
        resourceName: "regenerated",
        currentOwner: "my-app",
      },
      {
        resourceType: "pipeline.service",
        resourceLabel: "Resolver namespace",
        resourceName: "renamed",
        currentOwner: "old-app",
      },
    ];
    await confirmOwnerConflict(conflicts, "my-app", "prompt", "id-2");

    expect(prompt.confirm).toHaveBeenCalledTimes(2);
    expect(vi.mocked(prompt.confirm).mock.calls[0]![0].message).toContain("Re-tag");
    expect(vi.mocked(prompt.confirm).mock.calls[1]![0].message).toContain("Update");
  });

  test.each([
    ["id regeneration", "my-app", "id-2"],
    ["missing config id", "my-app", undefined],
    ["name mismatch", "old-app", undefined],
  ])("lists conflicting resources by label (%s)", async (_label, currentOwner, appId) => {
    vi.mocked(logger.log).mockClear();
    const conflicts: OwnerConflict[] = [
      { resourceType: "executor", resourceLabel: "Executor", resourceName: "ex-1", currentOwner },
    ];
    await confirmOwnerConflict(conflicts, "my-app", "yes", appId);

    expect(vi.mocked(logger.log).mock.calls.flat()).toContain('    • Executor "ex-1"');
  });
});

describe("confirmUnmanagedResources", () => {
  aroundEach(async (runTest) => {
    await runTest();
    vi.restoreAllMocks();
  });

  test("lists unmanaged resources by label", async () => {
    vi.mocked(logger.log).mockClear();

    await confirmUnmanagedResources(
      [{ resourceType: "executor", resourceLabel: "Executor", resourceName: "ex-1" }],
      "my-app",
      "yes",
    );

    expect(vi.mocked(logger.log).mock.calls.flat()).toContain('    • Executor "ex-1"');
  });

  test("says a workspace config manages a resource it marked, instead of another tool", async () => {
    vi.mocked(logger.warn).mockClear();
    vi.mocked(logger.log).mockClear();

    await confirmUnmanagedResources(
      [
        {
          resourceType: "tailordb.service",
          resourceLabel: "TailorDB namespace",
          resourceName: "main",
          managedBy: "workspace",
        },
      ],
      "my-app",
      "dry-run",
    );

    const lines = vi.mocked(logger.log).mock.calls.flat().join("\n");
    expect(logger.warn).toHaveBeenCalledWith("Resources managed by a workspace config were found:");
    expect(lines).toContain('    • TailorDB namespace "main"');
    expect(lines).toContain('Continuing moves them to "my-app"');
    expect(lines).not.toContain("older SDK versions");
  });

  test.for([{ label: "a workspace config", appName: undefined, owner: "this workspace config" }])(
    "names $label in the prompt",
    async ({ appName, owner }) => {
      const { prompt } = await import("#/cli/ui/prompt");
      vi.mocked(prompt.confirm).mockResolvedValueOnce(true);

      await confirmUnmanagedResources(
        [{ resourceType: "executor", resourceLabel: "Executor", resourceName: "ex-1" }],
        appName,
        "prompt",
      );

      expect(prompt.confirm).toHaveBeenCalledWith(
        expect.objectContaining({
          message: `Allow tailor to manage these resources for ${owner}?`,
        }),
      );
    },
  );
});

describe("confirmMigrationCheckpointRepairs", () => {
  let prompt: typeof promptModule;

  aroundEach(async (runTest) => {
    ({ prompt } = await import("#/cli/ui/prompt"));
    await runTest();
    vi.restoreAllMocks();
  });

  test("does not prompt when there are no checkpoint repairs", async () => {
    await confirmMigrationCheckpointRepairs([], "prompt");
    expect(prompt.confirm).not.toHaveBeenCalled();
  });

  test("prompts once for all checkpoint repairs", async () => {
    vi.mocked(prompt.confirm).mockResolvedValue(true);

    await confirmMigrationCheckpointRepairs(
      [
        {
          namespace: "analytics",
          from: 8,
          to: 0,
          fromHistoryId: null,
          toHistoryId: "hanalytics",
        },
        {
          namespace: "tailordb",
          from: 5,
          to: 0,
          fromHistoryId: null,
          toHistoryId: "htailordb",
        },
      ],
      "prompt",
    );

    expect(prompt.confirm).toHaveBeenCalledTimes(1);
    expect(vi.mocked(prompt.confirm).mock.calls[0]![0].message).toContain(
      "Reset these migration checkpoints",
    );
    expect(vi.mocked(logger.log).mock.calls.flat().join("\n")).toContain(
      "The checkpoint reset itself changes only metadata",
    );
    expect(vi.mocked(logger.log).mock.calls.flat().join("\n")).toContain(
      "Migration history ID: <unset> → hanalytics",
    );
    expect(vi.mocked(logger.log).mock.calls.flat().join("\n")).toContain(
      "Migration history ID: <unset> → htailordb",
    );
    expect(vi.mocked(logger.log).mock.calls.flat().join("\n")).toContain(
      "pending schema or data migrations",
    );
  });
});

describe("confirmMissingDependentApps", () => {
  let prompt: typeof promptModule;

  const missing: MissingDependentApp[] = [
    {
      resource: 'TailorDB table "Order"',
      resourceType: "tailordb.type",
      namespace: "db",
      name: "Order",
      scope: "resource",
      appId: "0191b0f4-1c4e-7d3a-9f2b-8c5a4e6d7b81",
      reason: "publish-events",
    },
  ];

  aroundEach(async (runTest) => {
    ({ prompt } = await import("#/cli/ui/prompt"));
    await runTest();
    vi.restoreAllMocks();
  });

  test("returns immediately when nothing is missing", async () => {
    await confirmMissingDependentApps([], "prompt");
    expect(prompt.confirm).not.toHaveBeenCalled();
  });

  test("names the absent application and the resource it depends on", async () => {
    await confirmMissingDependentApps(missing, "prompt");

    // The record names its dependent, so stating it the other way round tells the
    // reader to keep the wrong config in `--config`. Records live on the resource,
    // so the resource is what the message can point at.
    expect(vi.mocked(logger.log).mock.calls.flat().join("\n")).toContain(
      'application id 0191b0f4-1c4e-7d3a-9f2b-8c5a4e6d7b81 depends on TailorDB table "Order"',
    );
  });

  test("names publishSessionEvents as the option that keeps an Auth service publishing", async () => {
    vi.mocked(prompt.confirm).mockResolvedValue(false);
    const authMissing: MissingDependentApp[] = [
      {
        resource: 'Auth service "core-auth"',
        resourceType: "auth.service",
        name: "core-auth",
        scope: "resource",
        appId: "0191b0f4-1c4e-7d3a-9f2b-8c5a4e6d7b81",
        reason: "publish-events",
      },
    ];

    await expect(confirmMissingDependentApps(authMissing, "prompt")).rejects.toMatchObject({
      suggestion: expect.stringContaining("set publishSessionEvents explicitly"),
    });
    expect(vi.mocked(logger.log).mock.calls.flat().join("\n")).toContain(
      "set publishSessionEvents on",
    );
  });
});

describe("confirmWorkspaceTakeover", () => {
  let prompt: typeof promptModule;

  const takeovers: TakeoverConfirmation[] = [
    {
      resourceType: "tailordb.service",
      resourceLabel: "TailorDB namespace",
      resourceName: "shared-db",
      action: "update",
      currentOwner: "shop",
    },
    {
      resourceType: "executor",
      resourceLabel: "Executor",
      resourceName: "old-sync",
      action: "delete",
      currentOwner: "backoffice",
    },
    {
      resourceType: "workflow",
      resourceLabel: "Workflow",
      resourceName: "approval",
      action: "delete",
      currentOwner: "shop",
      openExecutions: 2,
    },
  ];

  aroundEach(async (runTest) => {
    ({ prompt } = await import("#/cli/ui/prompt"));
    await runTest();
    vi.restoreAllMocks();
  });

  test("returns immediately when nothing is taken over", async () => {
    await confirmWorkspaceTakeover([], "prompt");
    expect(prompt.confirm).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  test("lists the resources taken over and the ones deleted, then asks once", async () => {
    vi.mocked(prompt.confirm).mockResolvedValue(true);
    await confirmWorkspaceTakeover(takeovers, "prompt");

    const lines = vi
      .mocked(logger.log)
      .mock.calls.map(([line]) => String(line))
      .join("\n");
    expect(lines).toContain('TailorDB namespace "shared-db" (application "shop")');
    expect(lines).toContain('Executor "old-sync" (application "backoffice")');
    expect(lines).toContain(
      'Workflow "approval" with 2 executions that have not ended (application "shop")',
    );
    expect(lines).not.toContain("permanently remove");
    expect(prompt.confirm).toHaveBeenCalledTimes(1);
  });

  test("does not ask with --yes and says that the deploy deletes too", async () => {
    await confirmWorkspaceTakeover(takeovers, "yes");
    expect(prompt.confirm).not.toHaveBeenCalled();
    expect(logger.success).toHaveBeenCalledWith(
      "Taking over these resources and deleting the ones listed as deleted (--yes flag specified)...",
      { mode: "plain" },
    );
  });
});
