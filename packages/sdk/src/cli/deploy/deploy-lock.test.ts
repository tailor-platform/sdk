import { Code, ConnectError } from "@connectrpc/connect";
import { WorkflowExecution_Status } from "@tailor-platform/tailor-proto/workflow_resource_pb";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { collectWarnings } from "#/cli/errors/warnings";
import { fakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { deployLockRpcs, heldDeployLock } from "#/cli/test-helpers/deploy-lock";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest } from "#/cli/test-helpers/platform-login";
import {
  warnHeldDeployLock,
  withWorkspaceDeployLock,
  type WorkspaceDeployLockOptions,
} from "./deploy-lock";
import { deploySignal, followSignal, withDeploySignal } from "./signal";
import type { DeployLockProgressEvent } from "./progress-events";

const workspaceId = "11111111-2222-4333-8444-555555555555";
const RUN = "tailordb-migration--main-db--0002";
const EXECUTION = "0f8fad5b-d9cb-469f-a165-70867728950e";
const EXECUTION_LABEL = `e${EXECUTION.replaceAll("-", "")}`;

function lockClient() {
  return mockOperatorClient({
    ...deployLockRpcs(),
    listWorkflows: async ({ pageToken }) =>
      pageToken
        ? { workflows: [{ name: RUN }], nextPageToken: "" }
        : { workflows: [{ name: "report" }], nextPageToken: "next" },
    listWorkflowExecutions: async () => ({ executions: [] }),
    getWorkflowExecution: async () => ({
      execution: { id: EXECUTION, status: WorkflowExecution_Status.SUCCESS },
    }),
    getMetadata: async () => ({
      metadata: {
        labels: {
          "sdk-migration-in-progress": "m0002",
          "sdk-migration-execution": EXECUTION_LABEL,
        },
      },
    }),
  });
}

let client: ReturnType<typeof lockClient>;
let waits: DeployLockProgressEvent[];

const underLock = <T>(
  run: (awaitedRuns: ReadonlySet<string>) => Promise<T>,
  options: Partial<WorkspaceDeployLockOptions> = {},
): Promise<T> =>
  withWorkspaceDeployLock(
    {
      deps: fakeCliDeps({ client }),
      client,
      workspaceId,
      operation: "deploy",
      onWaiting: (wait) => waits.push(wait),
      ...options,
    },
    run,
  );

const activeTimes = (times: number) => {
  let left = times;
  client.listWorkflowExecutions.mockImplementation(async () => {
    left -= 1;
    return {
      executions: left < 0 ? [] : [{ id: EXECUTION, status: WorkflowExecution_Status.RUNNING }],
    };
  });
};

beforeEach(() => {
  vi.useFakeTimers();
  platformLoginForTest();
  client = lockClient();
  waits = [];
  return () => {
    vi.useRealTimers();
  };
});

test("stops waiting for the lock when the run is aborted", async () => {
  client.acquireDeployLock.mockRejectedValue(heldDeployLock());
  const controller = new AbortController();

  const run = withDeploySignal(controller.signal, () =>
    underLock(vi.fn(), { lockWaitTimeoutMs: 60_000 }),
  ).catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(500);
  controller.abort("stopped");
  await vi.advanceTimersByTimeAsync(60_000);

  await expect(run).resolves.toBe("stopped");
  expect(client.acquireDeployLock).toHaveBeenCalledOnce();
});

describe("migration runs of earlier deploys", () => {
  test("are looked up under the lock, and the command runs when none is active", async () => {
    await expect(underLock(async () => "done")).resolves.toBe("done");

    expect(client.listWorkflowExecutions.mock.calls.map(([request]) => request)).toEqual([
      expect.objectContaining({ workspaceId, workflowName: RUN }),
    ]);
    const [acquired] = client.acquireDeployLock.mock.invocationCallOrder;
    const [listed] = client.listWorkflows.mock.invocationCallOrder;
    expect(acquired).toBeLessThan(listed ?? 0);
  });

  test("stop the command and release the lock while one is active", async () => {
    activeTimes(1);
    const run = vi.fn();

    await expect(underLock(run)).rejects.toMatchObject({
      code: "MIGRATION_EXECUTION_ACTIVE",
      message: `Migration main-db/0002 has an execution that is still running (${EXECUTION}).`,
      context: { executionId: EXECUTION },
    });
    expect(run).not.toHaveBeenCalled();
    expect(client.releaseDeployLock).toHaveBeenCalledOnce();
  });

  test("are waited for within the lock wait timeout", async () => {
    activeTimes(2);

    const run = underLock(async (awaitedRuns) => [...awaitedRuns], { lockWaitTimeoutMs: 60_000 });
    await vi.advanceTimersByTimeAsync(60_000);

    await expect(run).resolves.toEqual([]);
    expect(waits).toEqual([
      {
        type: "waitingForMigrationRun",
        namespace: "main-db",
        migrationNumber: 2,
        executionId: EXECUTION,
      },
    ]);
  });

  test("stop the command once the lock wait timeout passed", async () => {
    activeTimes(100);

    const run = underLock(vi.fn(), { lockWaitTimeoutMs: 10_000 }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(20_000);

    await expect(run).resolves.toMatchObject({ code: "MIGRATION_EXECUTION_ACTIVE" });
  });

  test("release the lock when they cannot be looked up", async () => {
    const down = new ConnectError("denied", Code.PermissionDenied);
    client.listWorkflowExecutions.mockRejectedValueOnce(down);

    await expect(underLock(vi.fn())).rejects.toBe(down);
    expect(client.releaseDeployLock).toHaveBeenCalledOnce();
  });

  test("are waited for without a limit when the deploy takes them over", async () => {
    activeTimes(1);
    let polls = 0;
    client.getWorkflowExecution.mockImplementation(async () => {
      polls += 1;
      return {
        execution: {
          id: EXECUTION,
          status: polls < 100 ? WorkflowExecution_Status.RUNNING : WorkflowExecution_Status.SUCCESS,
        },
      };
    });

    const run = underLock(async (awaitedRuns) => [...awaitedRuns], {
      resumedNamespaces: ["main-db"],
    });
    await vi.advanceTimersByTimeAsync(600_000);

    await expect(run).resolves.toEqual([EXECUTION]);
    expect(waits).toHaveLength(1);
    expect(polls).toBe(100);
  });

  test.each([
    { which: "the recorded run is another one", execution: `e${"0".repeat(32)}`, record: "m0002" },
    { which: "the record names another migration", execution: EXECUTION_LABEL, record: "m0003" },
    { which: "the recorded run is not resumed", execution: EXECUTION_LABEL, record: "m0002-main" },
    {
      which: "the deploy does not define their namespace",
      execution: EXECUTION_LABEL,
      record: "m0002",
      resumed: "other",
    },
  ])("stop a deploy that would not take them over: $which", async (run) => {
    const { execution, record, resumed = "main-db" } = run;
    activeTimes(1);
    client.getMetadata.mockResolvedValueOnce({
      metadata: {
        labels: { "sdk-migration-in-progress": record, "sdk-migration-execution": execution },
      },
    });

    await expect(underLock(vi.fn(), { resumedNamespaces: [resumed] })).rejects.toMatchObject({
      code: "MIGRATION_EXECUTION_ACTIVE",
    });
  });
});

test("a deploy stops with a signal that aborted before it followed it", async () => {
  await withDeploySignal(undefined, async () => {
    followSignal(AbortSignal.abort("lost"));

    expect(deploySignal()?.reason).toBe("lost");
  });
});

test("a dry run does not warn of the lock it runs under", async () => {
  const { warnings } = await collectWarnings(() =>
    underLock(async () => warnHeldDeployLock(client, workspaceId)),
  );

  expect(client.getDeployLock).not.toHaveBeenCalled();
  expect(warnings).toEqual([]);
});

test("a dry run goes on with a warning when the lock cannot be read", async () => {
  client.getDeployLock.mockRejectedValueOnce(new ConnectError("denied", Code.PermissionDenied));

  const { warnings } = await collectWarnings(() => warnHeldDeployLock(client, workspaceId));

  expect(warnings).toMatchObject([{ type: "deployLockUnknown", context: { workspaceId } }]);
});
