import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { PageDirection } from "@tailor-platform/tailor-proto/resource_pb";
import {
  WorkflowExecution_Status,
  WorkflowExecutionSchema,
} from "@tailor-platform/tailor-proto/workflow_resource_pb";
import { describe, expect, test } from "vitest";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import {
  activeWorkflowExecutionFilter,
  findActiveTemporaryWorkflowExecution,
  isExecutionActive,
} from "./temporary-workflow";

const allStatuses = Object.values(WorkflowExecution_Status).filter(
  (value): value is WorkflowExecution_Status => typeof value === "number",
);

describe("activeWorkflowExecutionFilter", () => {
  test("leaves out exactly the statuses that isExecutionActive rejects", () => {
    const excluded = activeWorkflowExecutionFilter().and.map(
      ({ condition }) => condition?.value?.kind.value,
    );

    expect(excluded.toSorted()).toEqual(
      allStatuses
        .filter((status) => !isExecutionActive(create(WorkflowExecutionSchema, { status })))
        .toSorted(),
    );
    expect(excluded).toEqual(
      expect.arrayContaining([
        WorkflowExecution_Status.SUCCESS,
        WorkflowExecution_Status.FAILED,
        WorkflowExecution_Status.CANCELED,
      ]),
    );
  });
});

describe("findActiveTemporaryWorkflowExecution", () => {
  test("asks the platform for the newest execution that has not finished", async () => {
    const client = mockOperatorClient({
      listWorkflowExecutions: {
        executions: [{ id: "exec-1", status: WorkflowExecution_Status.RUNNING }],
        nextPageToken: "",
      },
    });

    const found = await findActiveTemporaryWorkflowExecution(client, "ws", "wf");

    expect(found?.id).toBe("exec-1");
    expect(client.listWorkflowExecutions).toHaveBeenCalledWith({
      workspaceId: "ws",
      workflowName: "wf",
      pageSize: 1,
      pageDirection: PageDirection.DESC,
      filter: activeWorkflowExecutionFilter(),
    });
  });

  test("finds nothing when every execution has finished", async () => {
    const client = mockOperatorClient({
      listWorkflowExecutions: { executions: [], nextPageToken: "" },
    });

    await expect(findActiveTemporaryWorkflowExecution(client, "ws", "wf")).resolves.toBeUndefined();
  });

  test("finds nothing when the workflow does not exist", async () => {
    const client = mockOperatorClient({
      listWorkflowExecutions: () => Promise.reject(new ConnectError("gone", Code.NotFound)),
    });

    await expect(findActiveTemporaryWorkflowExecution(client, "ws", "wf")).resolves.toBeUndefined();
  });
});
