import { stripVTControlCharacters } from "node:util";
import { runCommand } from "@politty/zod";
import { WorkflowExecution_Status } from "@tailor-platform/tailor-proto/workflow_resource_pb";
import { aroundEach, describe, expect, test, vi } from "vitest";
import { captureStderr, captureStdout } from "#/cli/test-helpers/capture-output";
import { fakeCliDeps, type FakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest, testWorkspaceId } from "#/cli/test-helpers/platform-login";
import { logger } from "#/cli/ui/logger";
import { waitCommand, waitWorkflowExecutionWith } from "./wait";
import type { MessageInitShape } from "@bufbuild/protobuf";
import type { WorkflowExecutionSchema } from "@tailor-platform/tailor-proto/workflow_resource_pb";

function execution(
  status: WorkflowExecution_Status,
): MessageInitShape<typeof WorkflowExecutionSchema> {
  return {
    id: "execution-1",
    workflowName: "my-workflow",
    status,
    jobExecutions: [],
  };
}

describe("workflow wait command", () => {
  let deps: FakeCliDeps;

  aroundEach(async (runTest) => {
    platformLoginForTest({ workspaceId: testWorkspaceId });
    deps = fakeCliDeps({
      client: mockOperatorClient({
        getWorkflowExecution: {
          execution: execution(WorkflowExecution_Status.SUCCESS),
        },
      }),
    });
    await runTest();
  });

  test("emits one parseable JSON object in json mode", async () => {
    using stdout = captureStdout();
    using _stderr = captureStderr();
    using _json = jsonMode();

    await runCommand(
      waitCommand,
      ["execution-1", "--until", "success", "--timeout", "1s", "--interval", "1ms"],
      { deps },
    );

    expect(JSON.parse(stdout.output)).toMatchObject({
      id: "execution-1",
      status: "SUCCESS",
      statusClass: "success",
      attempts: 1,
      timedOut: false,
      lastError: null,
    });
  });

  test("renders the wait's progress and outcome outside JSON mode", async () => {
    using stderr = captureStderr();
    using _stdout = captureStdout();
    using _json = jsonMode(false);

    await runCommand(waitCommand, ["execution-1", "--until", "success", "--interval", "1ms"], {
      deps,
    });

    expect(stderr.output).toContain("Status: SUCCESS");
    expect(stderr.output).toContain("Completed: SUCCESS");
  });
});

describe("waitWorkflowExecution", () => {
  let deps: FakeCliDeps;

  aroundEach(async (runTest) => {
    platformLoginForTest({ workspaceId: testWorkspaceId });
    deps = fakeCliDeps({
      client: mockOperatorClient({
        getWorkflowExecution: {
          execution: execution(WorkflowExecution_Status.SUCCESS),
        },
      }),
    });
    await runTest();
  });

  test("prints nothing by default", async () => {
    using stderr = captureStderr();
    using _json = jsonMode(false);

    await waitWorkflowExecutionWith(deps, { executionId: "execution-1", until: "success" });

    expect(stderr.output).toBe("");
  });

  test.each([false, true])(
    "prints its progress when showProgress asks, also in JSON mode (%s), and still reports it to an async listener, warning once when it rejects",
    async (json) => {
      using stderr = captureStderr();
      using _json = jsonMode(json);
      using warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
      const events: string[] = [];

      await waitWorkflowExecutionWith(deps, {
        executionId: "execution-1",
        until: "success",
        // oxlint-disable-next-line typescript/no-deprecated -- pins what the deprecated option still prints
        showProgress: true,
        // oxlint-disable-next-line typescript/no-misused-promises -- an async listener type-checks against onProgress, which is what this pins
        onProgress: async (event) => {
          events.push(event.type);
          throw new Error("rejected");
        },
      });

      expect(stripVTControlCharacters(stderr.output)).toContain("Status: SUCCESS");
      expect(stripVTControlCharacters(stderr.output)).toContain("Completed: SUCCESS");
      expect(events).toEqual(["statusChanged", "polled"]);
      await vi.waitFor(() => {
        expect(warn.mock.calls).toEqual([["A progress listener failed: rejected"]]);
      });
    },
  );

  test("reports its progress, and stops before loading the workspace when the signal has aborted", async () => {
    const events: string[] = [];
    const unreachable = fakeCliDeps();

    await waitWorkflowExecutionWith(deps, {
      executionId: "execution-1",
      until: "success",
      onProgress: (event) => events.push(event.type),
    });

    expect(events).toEqual(["statusChanged", "polled"]);
    await expect(
      waitWorkflowExecutionWith(unreachable, {
        executionId: "execution-1",
        signal: AbortSignal.abort("stopped"),
      }),
    ).rejects.toBe("stopped");
    expect(unreachable.initOperatorClient).not.toHaveBeenCalled();
  });
});
