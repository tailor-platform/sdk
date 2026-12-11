import { assertType, describe, test } from "vitest";
import { createWorkflow, createWorkflowJob } from "#/configure/services/workflow/index";
import { type GetWorkflowTypedOptions } from "./get";

const mainJob = createWorkflowJob({
  name: "main",
  body: () => ({ ok: true as const }),
});

const myWorkflow = createWorkflow({
  name: "my-workflow",
  mainJob,
});

describe("getWorkflow API types", () => {
  test("accepts typed options with workflow definition", () => {
    assertType<GetWorkflowTypedOptions<typeof myWorkflow>>({
      workflow: myWorkflow,
    });

    assertType<GetWorkflowTypedOptions<typeof myWorkflow>>({
      workflow: myWorkflow,
      workspaceId: "ws-1",
      profile: "dev",
    });
  });

  test("works with default generic when GetWorkflowTypedOptions generic is omitted", () => {
    assertType<GetWorkflowTypedOptions>({
      workflow: myWorkflow,
    });

    assertType<GetWorkflowTypedOptions>({
      workflow: { name: "any-workflow" },
    });
  });

  test("rejects legacy options shape in typed overload", () => {
    assertType<GetWorkflowTypedOptions>({
      // @ts-expect-error - typed overload requires workflow, not name
      name: "legacy-workflow",
    });
  });
});
