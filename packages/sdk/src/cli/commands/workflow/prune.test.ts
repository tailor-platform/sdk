import { runCommand as invoke } from "@politty/zod";
import { describe, expect, test, vi } from "vitest";
import { initOperatorClient } from "#/cli/shared/client";
import { captureStderr, captureStdout } from "#/cli/shared/test-helpers/capture-output";
import { jsonMode } from "#/cli/shared/test-helpers/json-mode";
import { mockOperatorClient } from "#/cli/shared/test-helpers/operator-client";
import { reclaimWorkflowRuns } from "#/cli/shared/workflow-run";
import { pruneCommand } from "./prune";

vi.mock("#/cli/shared/context", () => ({
  loadAccessToken: vi.fn().mockResolvedValue("mock-token"),
  loadWorkspaceId: vi.fn().mockResolvedValue("12345678-1234-4abc-8def-123456789012"),
  loadMachineUserName: vi.fn().mockResolvedValue(undefined),
  readPlatformConfig: vi.fn().mockResolvedValue({ profiles: { staging: {} } }),
}));

vi.mock("#/cli/shared/client", async (importActual) => ({
  ...(await importActual<object>()),
  initOperatorClient: vi.fn(),
}));

vi.mock("#/cli/shared/workflow-run", async (importActual) => ({
  ...(await importActual<object>()),
  reclaimWorkflowRuns: vi.fn(),
}));

const WORKSPACE_ID = "12345678-1234-4abc-8def-123456789012";
const leftover = { kind: "job function", name: "tmp-run-r1-orphan" } as const;

function prepare(result: Partial<Awaited<ReturnType<typeof reclaimWorkflowRuns>>> = {}) {
  vi.mocked(initOperatorClient).mockResolvedValue(mockOperatorClient({}));
  vi.mocked(reclaimWorkflowRuns)
    .mockReset()
    .mockResolvedValue({
      removed: [],
      keptUnlabeled: [],
      removedUnlabeled: [],
      deferred: [],
      ...result,
    });
}

describe("workflow prune", () => {
  test("removes finished runs at once, ignoring the grace that protects a waiting command", async () => {
    prepare({ removed: ["tmp-run-r1", "tmp-run-r2"] });
    using stdout = captureStdout();
    using _stderr = captureStderr();
    using _json = jsonMode();

    await invoke(pruneCommand, []);

    expect(reclaimWorkflowRuns).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: WORKSPACE_ID,
        ignoreFinishedGrace: true,
        includeUnlabeled: false,
      }),
    );
    expect(JSON.parse(stdout.output)).toEqual({
      removed: ["tmp-run-r1", "tmp-run-r2"],
      unlabeled: { kept: [], removed: [] },
      deferred: [],
    });
  });

  test("hands the profile to the sweep, so its warnings can name it", async () => {
    prepare();
    using _stdout = captureStdout();
    using _stderr = captureStderr();
    using _json = jsonMode();

    await invoke(pruneCommand, ["--profile", "staging"]);

    expect(reclaimWorkflowRuns).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: WORKSPACE_ID, profile: "staging" }),
    );
  });

  test("lists the runs it left for now in JSON, with when they can be removed", async () => {
    prepare({ deferred: [{ name: "tmp-run-r1", retryAt: new Date("2026-12-01T00:01:00Z") }] });
    using stdout = captureStdout();
    using _stderr = captureStderr();
    using _json = jsonMode();

    await invoke(pruneCommand, []);

    expect(JSON.parse(stdout.output)).toMatchObject({
      deferred: [{ name: "tmp-run-r1", retryAt: "2026-12-01T00:01:00.000Z" }],
    });
  });

  test("warns about the runs it left for now and says when to run it again, keeping the flags", async () => {
    prepare();
    vi.mocked(reclaimWorkflowRuns).mockImplementation(async ({ now }) => ({
      removed: [],
      keptUnlabeled: [],
      removedUnlabeled: [],
      deferred: [
        { name: "tmp-run-r1", retryAt: new Date(now.getTime() + 12_000) },
        { name: "tmp-run-r2", retryAt: new Date(now.getTime() + 25_010) },
      ],
    }));
    using _stdout = captureStdout();
    using stderr = captureStderr();

    await invoke(pruneCommand, ["--include-unlabeled", "--profile", "staging"]);

    expect(stderr.output).toContain("tmp-run-r1");
    expect(stderr.output).toContain("tmp-run-r2");
    expect(stderr.output).toContain("26 second(s)");
    expect(stderr.output).toContain(
      `workflow prune --include-unlabeled --workspace-id=${WORKSPACE_ID} --profile=staging`,
    );
  });

  test("warns about a single run it left for now", async () => {
    prepare({ deferred: [{ name: "tmp-run-r1", retryAt: new Date(Date.now() + 30_000) }] });
    using _stdout = captureStdout();
    using stderr = captureStderr();

    await invoke(pruneCommand, []);

    expect(stderr.output).toContain("Left 1 run(s)");
  });

  test("warns about unlabeled resources it leaves, naming the flag that removes them", async () => {
    prepare({ keptUnlabeled: [leftover] });
    using _stdout = captureStdout();
    using stderr = captureStderr();

    await invoke(pruneCommand, []);

    expect(stderr.output).toContain("tmp-run-r1-orphan");
    expect(stderr.output).toContain("job function");
    expect(stderr.output).toContain("--include-unlabeled");
  });

  test("--include-unlabeled asks the sweep to remove them and says which it removed", async () => {
    prepare({ removedUnlabeled: [leftover] });
    using stdout = captureStdout();
    using _stderr = captureStderr();
    using _json = jsonMode();

    await invoke(pruneCommand, ["--include-unlabeled"]);

    expect(reclaimWorkflowRuns).toHaveBeenCalledWith(
      expect.objectContaining({ includeUnlabeled: true }),
    );
    expect(JSON.parse(stdout.output)).toMatchObject({ unlabeled: { removed: [leftover] } });
  });

  test("does not warn when nothing unlabeled or deferred is left", async () => {
    prepare({ removed: ["tmp-run-r1"] });
    using _stdout = captureStdout();
    using stderr = captureStderr();

    await invoke(pruneCommand, []);

    expect(stderr.output).not.toContain("--include-unlabeled");
    expect(stderr.output).not.toContain("second(s)");
  });
});
