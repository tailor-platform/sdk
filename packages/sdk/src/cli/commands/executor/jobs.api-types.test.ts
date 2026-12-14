import { assertType, describe, test } from "vitest";
import { createExecutor } from "#/configure/services/executor/index";
import { scheduleTrigger } from "#/configure/services/executor/trigger/schedule";
import {
  type ListExecutorJobsTypedOptions,
  type GetExecutorJobTypedOptions,
  type WatchExecutorJobTypedOptions,
} from "./jobs";

const myExecutor = createExecutor({
  name: "my-executor",
  trigger: scheduleTrigger({ cron: "0 12 * * *" }),
  operation: {
    kind: "function",
    body: () => {},
  },
});

describe("listExecutorJobs API types", () => {
  test("accepts typed options with executor definition", () => {
    assertType<ListExecutorJobsTypedOptions<typeof myExecutor>>({
      executor: myExecutor,
    });

    assertType<ListExecutorJobsTypedOptions<typeof myExecutor>>({
      executor: myExecutor,
      status: "RUNNING",
      order: "asc",
      limit: 10,
      workspaceId: "ws-1",
      profile: "dev",
    });
  });

  test("rejects invalid order values", () => {
    assertType<ListExecutorJobsTypedOptions>({
      executor: { name: "any-executor" },
      // @ts-expect-error - only "asc" and "desc" are valid
      order: "oldest",
    });
  });

  test("works with default generic when ListExecutorJobsTypedOptions generic is omitted", () => {
    assertType<ListExecutorJobsTypedOptions>({
      executor: myExecutor,
    });

    assertType<ListExecutorJobsTypedOptions>({
      executor: { name: "any-executor" },
    });
  });

  test("rejects legacy options shape in typed overload", () => {
    assertType<ListExecutorJobsTypedOptions>({
      // @ts-expect-error - typed overload requires executor, not executorName
      executorName: "legacy-executor",
    });
  });
});

describe("getExecutorJob API types", () => {
  test("accepts typed options with executor definition", () => {
    assertType<GetExecutorJobTypedOptions<typeof myExecutor>>({
      executor: myExecutor,
      jobId: "job-1",
    });

    assertType<GetExecutorJobTypedOptions<typeof myExecutor>>({
      executor: myExecutor,
      jobId: "job-1",
      attempts: true,
      workspaceId: "ws-1",
      profile: "dev",
    });
  });

  test("works with default generic when GetExecutorJobTypedOptions generic is omitted", () => {
    assertType<GetExecutorJobTypedOptions>({
      executor: myExecutor,
      jobId: "job-1",
    });

    assertType<GetExecutorJobTypedOptions>({
      executor: { name: "any-executor" },
      jobId: "job-1",
    });
  });

  test("rejects legacy options shape in typed overload", () => {
    assertType<GetExecutorJobTypedOptions>({
      // @ts-expect-error - typed overload requires executor, not executorName
      executorName: "legacy-executor",
      jobId: "job-1",
    });
  });
});

describe("watchExecutorJob API types", () => {
  test("accepts typed options with executor definition", () => {
    assertType<WatchExecutorJobTypedOptions<typeof myExecutor>>({
      executor: myExecutor,
      jobId: "job-1",
    });

    assertType<WatchExecutorJobTypedOptions<typeof myExecutor>>({
      executor: myExecutor,
      jobId: "job-1",
      interval: 5000,
      logs: true,
      workspaceId: "ws-1",
      profile: "dev",
    });
  });

  test("works with default generic when WatchExecutorJobTypedOptions generic is omitted", () => {
    assertType<WatchExecutorJobTypedOptions>({
      executor: myExecutor,
      jobId: "job-1",
    });

    assertType<WatchExecutorJobTypedOptions>({
      executor: { name: "any-executor" },
      jobId: "job-1",
    });
  });

  test("rejects legacy options shape in typed overload", () => {
    assertType<WatchExecutorJobTypedOptions>({
      // @ts-expect-error - typed overload requires executor, not executorName
      executorName: "legacy-executor",
      jobId: "job-1",
    });
  });
});
