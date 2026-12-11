import { assertType, describe, test } from "vitest";
import { createExecutor } from "#/configure/services/executor/index";
import { scheduleTrigger } from "#/configure/services/executor/trigger/schedule";
import { type GetExecutorTypedOptions } from "./get";

const myExecutor = createExecutor({
  name: "my-executor",
  trigger: scheduleTrigger({ cron: "0 12 * * *" }),
  operation: {
    kind: "function",
    body: () => {},
  },
});

describe("getExecutor API types", () => {
  test("accepts typed options with executor definition", () => {
    assertType<GetExecutorTypedOptions<typeof myExecutor>>({
      executor: myExecutor,
    });

    assertType<GetExecutorTypedOptions<typeof myExecutor>>({
      executor: myExecutor,
      workspaceId: "ws-1",
      profile: "dev",
    });
  });

  test("works with default generic when GetExecutorTypedOptions generic is omitted", () => {
    assertType<GetExecutorTypedOptions>({
      executor: myExecutor,
    });

    assertType<GetExecutorTypedOptions>({
      executor: { name: "any-executor" },
    });
  });

  test("rejects legacy options shape in typed overload", () => {
    assertType<GetExecutorTypedOptions>({
      // @ts-expect-error - typed overload requires executor, not name
      name: "legacy-executor",
    });
  });
});
