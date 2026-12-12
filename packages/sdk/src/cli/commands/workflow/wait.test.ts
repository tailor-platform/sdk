import { runCommand } from "@politty/zod";
import { WorkflowExecution_Status } from "@tailor-platform/tailor-proto/workflow_resource_pb";
import { aroundEach, describe, expect, test } from "vitest";
import { captureStderr, captureStdout } from "#/cli/test-helpers/capture-output";
import { fakeCliDeps, type FakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest, testWorkspaceId } from "#/cli/test-helpers/platform-login";
import { waitCommand } from "./wait";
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
});
