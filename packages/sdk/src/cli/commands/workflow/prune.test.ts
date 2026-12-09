import { runCommand as invoke } from "@politty/zod";
import { describe, expect, test, vi } from "vitest";
import { captureStderr, captureStdout } from "#/cli/test-helpers/capture-output";
import { fakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest } from "#/cli/test-helpers/platform-login";
import { reclaimWorkflowRuns } from "#/cli/workflow/workflow-run";
import { pruneCommand } from "./prune";
import type * as ContextModule from "#/cli/platform/context";

vi.mock("#/cli/platform/context", async (importOriginal) => ({
  ...(await importOriginal<typeof ContextModule>()),
  loadMachineUserName: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("#/cli/workflow/workflow-run", async (importActual) => ({
  ...(await importActual<object>()),
  reclaimWorkflowRuns: vi.fn(),
}));

const WORKSPACE_ID = "12345678-1234-4abc-8def-123456789012";
const leftover = { kind: "job function", name: "tmp-run-r1-orphan" } as const;

function prepare(result: Partial<Awaited<ReturnType<typeof reclaimWorkflowRuns>>> = {}) {
  vi.mocked(reclaimWorkflowRuns)
    .mockReset()
    .mockResolvedValue({
      removed: [],
      keptUnlabeled: [],
      removedUnlabeled: [],
      deferred: [],
      ...result,
    });
  platformLoginForTest({
    workspaceId: WORKSPACE_ID,
    profiles: { staging: { workspaceId: WORKSPACE_ID } },
  });
  return fakeCliDeps({ client: mockOperatorClient({}) });
}

describe("workflow prune", () => {
  test("removes finished runs at once, ignoring the grace that protects a waiting command", async () => {
    const deps = prepare({ removed: ["tmp-run-r1", "tmp-run-r2"] });
    using stdout = captureStdout();
    using _stderr = captureStderr();
    using _json = jsonMode();

    await invoke(pruneCommand, [], { deps });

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

  test("lists the runs it left for now in JSON, with when they can be removed", async () => {
    const deps = prepare({
      deferred: [{ name: "tmp-run-r1", retryAt: new Date("2026-12-01T00:01:00Z") }],
    });
    using stdout = captureStdout();
    using _stderr = captureStderr();
    using _json = jsonMode();

    await invoke(pruneCommand, [], { deps });

    expect(JSON.parse(stdout.output)).toMatchObject({
      deferred: [{ name: "tmp-run-r1", retryAt: "2026-12-01T00:01:00.000Z" }],
    });
  });

  test("warns about the runs it left for now and says when to run it again, keeping the flags", async () => {
    const deps = prepare();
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

    await invoke(pruneCommand, ["--include-unlabeled", "--profile", "staging"], { deps });

    expect(stderr.output).toContain("tmp-run-r1");
    expect(stderr.output).toContain("tmp-run-r2");
    expect(stderr.output).toContain("26 second(s)");
    expect(stderr.output).toContain(
      `workflow prune --include-unlabeled --workspace-id=${WORKSPACE_ID} --profile=staging`,
    );
  });

  test("warns about a single run it left for now", async () => {
    const deps = prepare({
      deferred: [{ name: "tmp-run-r1", retryAt: new Date(Date.now() + 30_000) }],
    });
    using _stdout = captureStdout();
    using stderr = captureStderr();

    await invoke(pruneCommand, [], { deps });

    expect(stderr.output).toContain("Left 1 run(s)");
  });

  test("warns about unlabeled resources it leaves, naming the flag that removes them", async () => {
    const deps = prepare({ keptUnlabeled: [leftover] });
    using _stdout = captureStdout();
    using stderr = captureStderr();

    await invoke(pruneCommand, [], { deps });

    expect(stderr.output).toContain("tmp-run-r1-orphan");
    expect(stderr.output).toContain("job function");
    expect(stderr.output).toContain("--include-unlabeled");
  });

  test("--include-unlabeled asks the sweep to remove them and says which it removed", async () => {
    const deps = prepare({ removedUnlabeled: [leftover] });
    using stdout = captureStdout();
    using _stderr = captureStderr();
    using _json = jsonMode();

    await invoke(pruneCommand, ["--include-unlabeled"], { deps });

    expect(reclaimWorkflowRuns).toHaveBeenCalledWith(
      expect.objectContaining({ includeUnlabeled: true }),
    );
    expect(JSON.parse(stdout.output)).toMatchObject({ unlabeled: { removed: [leftover] } });
  });

  test("does not warn when nothing unlabeled or deferred is left", async () => {
    const deps = prepare({ removed: ["tmp-run-r1"] });
    using _stdout = captureStdout();
    using stderr = captureStderr();

    await invoke(pruneCommand, [], { deps });

    expect(stderr.output).not.toContain("--include-unlabeled");
    expect(stderr.output).not.toContain("second(s)");
  });
});
