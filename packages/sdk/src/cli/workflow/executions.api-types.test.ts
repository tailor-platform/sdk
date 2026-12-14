import { assertType, describe, test } from "vitest";
import { createWorkflow, createWorkflowJob } from "#/configure/services/workflow/index";
import { type ListWorkflowExecutionsTypedOptions } from "./executions";

const mainJob = createWorkflowJob({
  name: "main",
  body: () => ({ ok: true as const }),
});

const myWorkflow = createWorkflow({
  name: "my-workflow",
  mainJob,
});

describe("listWorkflowExecutions API types", () => {
  test("accepts typed options with workflow definition", () => {
    assertType<ListWorkflowExecutionsTypedOptions<typeof myWorkflow>>({
      workflow: myWorkflow,
    });

    assertType<ListWorkflowExecutionsTypedOptions<typeof myWorkflow>>({
      workflow: myWorkflow,
      status: "RUNNING",
      order: "desc",
      limit: 25,
      workspaceId: "ws-1",
      profile: "dev",
    });
  });

  test("rejects invalid order values", () => {
    assertType<ListWorkflowExecutionsTypedOptions>({
      // @ts-expect-error - only "asc" and "desc" are valid
      order: "newest",
    });
  });

  test("allows omitting workflow for unfiltered listing", () => {
    assertType<ListWorkflowExecutionsTypedOptions<typeof myWorkflow>>({});

    assertType<ListWorkflowExecutionsTypedOptions<typeof myWorkflow>>({
      status: "SUCCESS",
    });
  });

  test("works with default generic when ListWorkflowExecutionsTypedOptions generic is omitted", () => {
    assertType<ListWorkflowExecutionsTypedOptions>({
      workflow: myWorkflow,
    });

    assertType<ListWorkflowExecutionsTypedOptions>({
      workflow: { name: "any-workflow" },
    });

    assertType<ListWorkflowExecutionsTypedOptions>({});
  });

  test("rejects legacy options shape in typed overload", () => {
    assertType<ListWorkflowExecutionsTypedOptions>({
      // @ts-expect-error - typed overload requires workflow, not workflowName
      workflowName: "legacy-workflow",
    });
  });
});
