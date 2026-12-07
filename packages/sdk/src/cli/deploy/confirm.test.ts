import { aroundEach, describe, expect, test, vi } from "vitest";
import {
  confirmMissingDependentApps,
  confirmMigrationCheckpointRepairs,
  confirmOwnerConflict,
  confirmUnmanagedResources,
  confirmWorkspaceTakeover,
  type MissingDependentApp,
  type OwnerConflict,
  type WorkspaceTakeover,
} from "./confirm";
import type { logger as loggerModule } from "#/cli/shared/logger";
import type { prompt as promptModule } from "#/cli/shared/prompt";

vi.mock("#/cli/shared/logger", async (importOriginal) => ({
  ...(await importOriginal()),
  logger: {
    log: vi.fn(),
    info: vi.fn(),
    success: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    newline: vi.fn(),
  },
  styles: {
    bold: (s: string) => s,
    info: (s: string) => s,
    success: (s: string) => s,
    warning: (s: string) => s,
    error: (s: string) => s,
    dim: (s: string) => s,
  },
}));

vi.mock("#/cli/shared/prompt", () => ({
  prompt: {
    confirm: vi.fn().mockResolvedValue(true),
  },
}));

describe("confirmOwnerConflict", () => {
  let prompt: typeof promptModule;

  aroundEach(async (runTest) => {
    ({ prompt } = await import("#/cli/shared/prompt"));
    await runTest();
    vi.restoreAllMocks();
  });

  test("returns immediately when conflicts is empty", async () => {
    await confirmOwnerConflict([], "my-app", "prompt");
    expect(prompt.confirm).not.toHaveBeenCalled();
  });

  test("uses the id-regeneration prompt when currentOwner equals appName", async () => {
    const conflicts: OwnerConflict[] = [
      {
        resourceType: "executor",
        resourceLabel: "Executor",
        resourceName: "ex-1",
        currentOwner: "my-app",
      },
    ];
    await confirmOwnerConflict(conflicts, "my-app", "prompt", "id-2");

    expect(prompt.confirm).toHaveBeenCalledTimes(1);
    const message = vi.mocked(prompt.confirm).mock.calls[0]![0].message;
    expect(message).toContain("Re-tag");
    expect(message).toContain("my-app");
    expect(message).not.toContain("name mismatch");
  });

  test("does not claim the id was regenerated when the config resolves without one", async () => {
    // Nothing was generated on these paths (a config that re-exports
    // defineConfig(), a local --dry-run, tailor remove) — the id is simply absent.
    const conflicts: OwnerConflict[] = [
      {
        resourceType: "executor",
        resourceLabel: "Executor",
        resourceName: "ex-1",
        currentOwner: "my-app",
      },
    ];
    await confirmOwnerConflict(conflicts, "my-app", "prompt", undefined);

    const message = vi.mocked(prompt.confirm).mock.calls[0]![0].message;
    expect(message).not.toContain("regenerated");
    expect(message).not.toContain("new id");
    expect(message).toContain("by name");
  });

  test("uses the name-mismatch prompt when currentOwner differs from appName", async () => {
    const conflicts: OwnerConflict[] = [
      {
        resourceType: "executor",
        resourceLabel: "Executor",
        resourceName: "ex-1",
        currentOwner: "old-app",
      },
    ];
    await confirmOwnerConflict(conflicts, "new-app", "prompt");

    expect(prompt.confirm).toHaveBeenCalledTimes(1);
    const message = vi.mocked(prompt.confirm).mock.calls[0]![0].message;
    expect(message).toContain("Update");
    expect(message).toContain("new-app");
    expect(message).not.toContain("Re-tag");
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

  // The reported action pins which branch ran: asserting only that nothing was
  // prompted would pass even if the wrong one handled the conflict.
  test.each([
    ["id regeneration", "my-app", "my-app", "id-2", "Re-tagging resources with the new id"],
    ["missing config id", "my-app", "my-app", undefined, "Managing these resources by name"],
    ["name mismatch", "old-app", "new-app", undefined, "Updating resources"],
  ])(
    "reports the action without prompting when yes is true (%s)",
    async (_label, currentOwner, appName, appId, reported) => {
      const { logger } = await import("#/cli/shared/logger");
      const conflicts: OwnerConflict[] = [
        { resourceType: "executor", resourceLabel: "Executor", resourceName: "ex-1", currentOwner },
      ];
      await confirmOwnerConflict(conflicts, appName, "yes", appId);

      expect(prompt.confirm).not.toHaveBeenCalled();
      expect(
        vi
          .mocked(logger.success)
          .mock.calls.map((call) => String(call[0]))
          .join("\n"),
      ).toContain(reported);
    },
  );

  test.each([
    ["id regeneration", "my-app", "my-app", "id-2", "Application id was regenerated"],
    ["missing config id", "my-app", "my-app", undefined, "No application id resolved"],
    ["name mismatch", "old-app", "new-app", undefined, "Application name mismatch detected"],
  ])(
    "warns without prompting or reporting an action in dry-run (%s)",
    async (_label, currentOwner, appName, appId, warning) => {
      const { logger } = await import("#/cli/shared/logger");
      const conflicts: OwnerConflict[] = [
        { resourceType: "executor", resourceLabel: "Executor", resourceName: "ex-1", currentOwner },
      ];
      await confirmOwnerConflict(conflicts, appName, "dry-run", appId);

      expect(prompt.confirm).not.toHaveBeenCalled();
      expect(String(vi.mocked(logger.warn).mock.calls[0]?.[0])).toContain(warning);
      expect(logger.success).not.toHaveBeenCalled();
    },
  );

  test.each([
    ["id regeneration", "my-app", "id-2"],
    ["missing config id", "my-app", undefined],
    ["name mismatch", "old-app", undefined],
  ])("lists conflicting resources by label (%s)", async (_label, currentOwner, appId) => {
    const { logger } = await import("#/cli/shared/logger");
    vi.mocked(logger.log).mockClear();
    const conflicts: OwnerConflict[] = [
      { resourceType: "executor", resourceLabel: "Executor", resourceName: "ex-1", currentOwner },
    ];
    await confirmOwnerConflict(conflicts, "my-app", "yes", appId);

    expect(vi.mocked(logger.log).mock.calls.flat()).toContain('    • Executor "ex-1"');
  });

  test("throws when the id-regeneration prompt is declined", async () => {
    vi.mocked(prompt.confirm).mockResolvedValueOnce(false);
    const conflicts: OwnerConflict[] = [
      {
        resourceType: "executor",
        resourceLabel: "Executor",
        resourceName: "ex-1",
        currentOwner: "my-app",
      },
    ];
    await expect(confirmOwnerConflict(conflicts, "my-app", "prompt", "id-2")).rejects.toThrow(
      /tagged with the previous id/,
    );
  });

  test("throws when the name-mismatch prompt is declined", async () => {
    vi.mocked(prompt.confirm).mockResolvedValueOnce(false);
    const conflicts: OwnerConflict[] = [
      {
        resourceType: "executor",
        resourceLabel: "Executor",
        resourceName: "ex-1",
        currentOwner: "old-app",
      },
    ];
    await expect(confirmOwnerConflict(conflicts, "new-app", "prompt")).rejects.toThrow(
      /managed by their current applications/,
    );
  });
});

describe("confirmUnmanagedResources", () => {
  aroundEach(async (runTest) => {
    await runTest();
    vi.restoreAllMocks();
  });

  test("lists unmanaged resources by label", async () => {
    const { logger } = await import("#/cli/shared/logger");
    vi.mocked(logger.log).mockClear();

    await confirmUnmanagedResources(
      [{ resourceType: "executor", resourceLabel: "Executor", resourceName: "ex-1" }],
      "my-app",
      "yes",
    );

    expect(vi.mocked(logger.log).mock.calls.flat()).toContain('    • Executor "ex-1"');
  });

  test("says a workspace config manages a resource it marked, instead of another tool", async () => {
    const { logger } = await import("#/cli/shared/logger");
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

  test.for([
    { label: "an application", appName: "my-app", owner: '"my-app"' },
    { label: "a workspace config", appName: undefined, owner: "this workspace config" },
  ])("names $label in the prompt", async ({ appName, owner }) => {
    const { prompt } = await import("#/cli/shared/prompt");
    vi.mocked(prompt.confirm).mockResolvedValueOnce(true);

    await confirmUnmanagedResources(
      [{ resourceType: "executor", resourceLabel: "Executor", resourceName: "ex-1" }],
      appName,
      "prompt",
    );

    expect(prompt.confirm).toHaveBeenCalledWith(
      expect.objectContaining({ message: `Allow tailor to manage these resources for ${owner}?` }),
    );
  });
});

describe("confirmMigrationCheckpointRepairs", () => {
  let prompt: typeof promptModule;

  aroundEach(async (runTest) => {
    ({ prompt } = await import("#/cli/shared/prompt"));
    await runTest();
    vi.restoreAllMocks();
  });

  test("does not prompt when there are no checkpoint repairs", async () => {
    await confirmMigrationCheckpointRepairs([], "prompt");
    expect(prompt.confirm).not.toHaveBeenCalled();
  });

  test("prompts once for all checkpoint repairs", async () => {
    vi.mocked(prompt.confirm).mockResolvedValue(true);
    const { logger } = await import("#/cli/shared/logger");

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

  test("rejects the deployment when the checkpoint repair is declined", async () => {
    vi.mocked(prompt.confirm).mockResolvedValue(false);

    await expect(
      confirmMigrationCheckpointRepairs(
        [
          {
            namespace: "tailordb",
            from: 5,
            to: 0,
            fromHistoryId: null,
            toHistoryId: "htailordb",
          },
        ],
        "prompt",
      ),
    ).rejects.toThrow(/Apply cancelled/);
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
    ({ prompt } = await import("#/cli/shared/prompt"));
    await runTest();
    vi.restoreAllMocks();
  });

  test("returns immediately when nothing is missing", async () => {
    await confirmMissingDependentApps([], "prompt");
    expect(prompt.confirm).not.toHaveBeenCalled();
  });

  test("asks before continuing without a recorded dependency", async () => {
    vi.mocked(prompt.confirm).mockResolvedValue(true);

    await confirmMissingDependentApps(missing, "prompt");

    expect(prompt.confirm).toHaveBeenCalledTimes(1);
  });

  test("names the absent application and the resource it depends on", async () => {
    const { logger } = await import("#/cli/shared/logger");

    await confirmMissingDependentApps(missing, "prompt");

    // The record names its dependent, so stating it the other way round tells the
    // reader to keep the wrong config in `--config`. Records live on the resource,
    // so the resource is what the message can point at.
    expect(vi.mocked(logger.log).mock.calls.flat().join("\n")).toContain(
      'application id 0191b0f4-1c4e-7d3a-9f2b-8c5a4e6d7b81 depends on TailorDB table "Order"',
    );
  });

  test("cancels the deploy when the answer is no", async () => {
    vi.mocked(prompt.confirm).mockResolvedValue(false);

    await expect(confirmMissingDependentApps(missing, "prompt")).rejects.toThrow(/Apply cancelled/);
  });

  test("names publishSessionEvents as the option that keeps an Auth service publishing", async () => {
    const { logger } = await import("#/cli/shared/logger");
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

    await expect(confirmMissingDependentApps(authMissing, "prompt")).rejects.toThrow(
      "set publishSessionEvents explicitly",
    );
    expect(vi.mocked(logger.log).mock.calls.flat().join("\n")).toContain(
      "set publishSessionEvents on",
    );
  });

  test("continues without asking when --yes is passed", async () => {
    await confirmMissingDependentApps(missing, "yes");

    expect(prompt.confirm).not.toHaveBeenCalled();
  });
});

describe("confirmWorkspaceTakeover", () => {
  let prompt: typeof promptModule;
  let logger: typeof loggerModule;

  const takeovers: WorkspaceTakeover[] = [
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
  ];

  aroundEach(async (runTest) => {
    ({ prompt } = await import("#/cli/shared/prompt"));
    ({ logger } = await import("#/cli/shared/logger"));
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
    expect(lines).not.toContain("permanently remove");
    expect(prompt.confirm).toHaveBeenCalledTimes(1);
  });

  test("does not ask with dry-run", async () => {
    await confirmWorkspaceTakeover(takeovers, "dry-run");
    expect(prompt.confirm).not.toHaveBeenCalled();
  });

  test.for([
    {
      label: "deletes too",
      takeovers,
      message:
        "Taking over these resources and deleting the ones listed as deleted (--yes flag specified)...",
    },
    {
      label: "only takes over",
      takeovers: takeovers.slice(0, 1),
      message: "Moving these resources under this workspace config (--yes flag specified)...",
    },
  ])("does not ask with --yes and says that the deploy $label", async ({ takeovers, message }) => {
    await confirmWorkspaceTakeover(takeovers, "yes");
    expect(prompt.confirm).not.toHaveBeenCalled();
    expect(logger.success).toHaveBeenCalledWith(message, { mode: "plain" });
  });

  test("cancels the deploy when the answer is no", async () => {
    vi.mocked(prompt.confirm).mockResolvedValueOnce(false);
    await expect(confirmWorkspaceTakeover(takeovers, "prompt")).rejects.toMatchObject({
      code: "DEPLOY_CANCELLED",
    });
  });
});
