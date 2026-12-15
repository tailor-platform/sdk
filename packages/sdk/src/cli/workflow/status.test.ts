import { WorkflowExecution_Status } from "@tailor-platform/tailor-proto/workflow_resource_pb";
import { describe, expect, test } from "vitest";
import { protoEnumNames } from "#/cli/platform/proto-enum";
import { classifyWorkflowExecutionStatus, isWorkflowExecutionFailureStatus } from "./status";
import type { WorkflowExecution } from "@tailor-platform/tailor-proto/workflow_resource_pb";

function execution(status: number): WorkflowExecution {
  return { status } as unknown as WorkflowExecution;
}

const EXPECTED_CLASS = {
  UNSPECIFIED: "transient",
  PENDING: "transient",
  PENDING_RESUME: "transient",
  RUNNING: "transient",
  SUCCESS: "success",
  FAILED: "failure",
  PENDING_RETRY: "transient",
  WAITING: "suspended",
  CANCELED: "failure",
  CANCELING: "transient",
} as const;

describe("classifyWorkflowExecutionStatus", () => {
  test("covers every status the proto defines", () => {
    expect(Object.keys(EXPECTED_CLASS)).toEqual(protoEnumNames(WorkflowExecution_Status));
  });

  test.each(Object.entries(EXPECTED_CLASS))("classifies %s as %s", (name, expected) => {
    const status = WorkflowExecution_Status[name as keyof typeof EXPECTED_CLASS];
    expect(classifyWorkflowExecutionStatus(execution(status), "terminal").statusClass).toBe(
      expected,
    );
  });

  test("keeps waiting on a status newer than the stubs", () => {
    expect(classifyWorkflowExecutionStatus(execution(9999), "terminal").statusClass).toBe(
      "transient",
    );
  });
});

describe("workflow execution status predicates", () => {
  test("flags FAILED and CANCELED as failure", () => {
    expect(isWorkflowExecutionFailureStatus(WorkflowExecution_Status.FAILED)).toBe(true);
    expect(isWorkflowExecutionFailureStatus(WorkflowExecution_Status.CANCELED)).toBe(true);
    expect(isWorkflowExecutionFailureStatus(WorkflowExecution_Status.SUCCESS)).toBe(false);
  });
});
