import { describe, expect, test } from "vitest";
import {
  ConcurrencyPolicySchema,
  ExecutionPolicyKeySchema,
  ExecutionPolicyNameSchema,
  RetryPolicySchema,
  WorkflowJobFunctionExecutionPolicySchema,
  WorkflowJobSchema,
  WorkflowSchema,
} from "./schema";

const RESOURCE_NAME_MESSAGE =
  "must be 3-63 lowercase letters, digits, or hyphens, starting and ending with a letter or digit";

describe("ExecutionPolicyNameSchema", () => {
  test.each([
    ["premium", true],
    ["per-tenant", true],
    ["a-b", true],
    // Too short (min 3 chars).
    ["ab", false],
    // Cannot start with '-'.
    ["-foo", false],
    // Cannot end with '-'.
    ["foo-", false],
    // Uppercase not allowed.
    ["Foo", false],
    // ':' not allowed in name.
    ["a:b", false],
    // '.' not allowed in name.
    ["a.b", false],
    // '*' not allowed in name.
    ["foo*", false],
  ])("%s → %s", (input, expected) => {
    expect(ExecutionPolicyNameSchema.safeParse(input).success).toBe(expected);
  });
});

describe("ExecutionPolicyKeySchema (Phase 3 grammar)", () => {
  test.each([
    ["premium", true],
    ["tenant-api", true],
    ["tenant_api", true],
    ["a1", true],
    ["tenant-api*", true],
    ["tenant.api*", true],
    ["tenant.api", true],
    ["foo:bar", true],
    ["foo:bar*", true],
    // Cannot start with '-'.
    ["-foo", false],
    // Cannot start with ':'.
    [":foo", false],
    // Cannot start with '*'.
    ["*foo", false],
    // Wildcard only allowed at end (single char).
    ["a**", false],
    // Uppercase not allowed.
    ["Foo", false],
    // Too short (min 2 chars).
    ["a", false],
  ])("%s → %s", (input, expected) => {
    expect(ExecutionPolicyKeySchema.safeParse(input).success).toBe(expected);
  });

  test("states the key rule in words", () => {
    expect(ExecutionPolicyKeySchema.safeParse("Foo").error?.issues[0]?.message).toBe(
      "must be 2-64 lowercase letters, digits, or _ : . -, starting with a letter or digit and ending with a letter, a digit, or a trailing *",
    );
  });
});

describe("WorkflowJobFunctionExecutionPolicySchema", () => {
  test("accepts a valid policy with concurrency", () => {
    const result = WorkflowJobFunctionExecutionPolicySchema.safeParse({
      name: "per-tenant",
      key: "tenant-api*",
      concurrencyPolicy: { maxConcurrentExecutions: 3 },
    });
    expect(result.success).toBe(true);
  });

  test("accepts a valid policy without concurrency", () => {
    const result = WorkflowJobFunctionExecutionPolicySchema.safeParse({
      name: "premium",
      key: "premium",
    });
    expect(result.success).toBe(true);
  });

  test("rejects invalid name grammar", () => {
    const result = WorkflowJobFunctionExecutionPolicySchema.safeParse({
      name: "Bad-Name",
      key: "ok",
    });
    expect(result.success).toBe(false);
  });

  test("rejects invalid key grammar", () => {
    const result = WorkflowJobFunctionExecutionPolicySchema.safeParse({
      name: "premium",
      key: "!bad",
    });
    expect(result.success).toBe(false);
  });
});

describe("workflow and job names", () => {
  const job = (name: string) => ({ name, start: () => {}, body: () => {} });

  test("rejects a job name the platform rejects", () => {
    const result = WorkflowJobSchema.safeParse(job("processOrder"));

    expect(result.error?.issues).toEqual([
      expect.objectContaining({ path: ["name"], message: RESOURCE_NAME_MESSAGE }),
    ]);
  });

  test("rejects workflow and main job names the platform rejects", () => {
    const result = WorkflowSchema.safeParse({ name: "order_sync", mainJob: job("processOrder") });

    expect(result.error?.issues).toEqual([
      expect.objectContaining({ path: ["name"], message: RESOURCE_NAME_MESSAGE }),
      expect.objectContaining({ path: ["mainJob", "name"], message: RESOURCE_NAME_MESSAGE }),
    ]);
  });
});

describe("RetryPolicySchema", () => {
  const validPolicy = {
    maxRetries: 3,
    initialBackoff: "1s",
    maxBackoff: "30s",
    backoffMultiplier: 2,
  };
  const issuesOf = (policy: object) =>
    RetryPolicySchema.safeParse({ ...validPolicy, ...policy }).error?.issues.map(
      ({ path, message }) => ({ path, message }),
    );

  test("accepts a policy within the Platform's limits", () => {
    expect(issuesOf({ initialBackoff: "500ms", maxBackoff: "60m" })).toBeUndefined();
  });

  test.each([
    [
      "more than 10 retries",
      { maxRetries: 11 },
      {
        path: ["maxRetries"],
        message:
          "must be greater than or equal to 0 and less than or equal to 10 (write 0 by omitting retryPolicy)",
      },
    ],
    [
      "an initial backoff above 1 hour",
      { initialBackoff: "61m", maxBackoff: "120m" },
      {
        path: ["initialBackoff"],
        message: "must be greater than or equal to 0s and less than or equal to 3600s",
      },
    ],
    [
      "an initial backoff above the max backoff",
      { initialBackoff: "1m", maxBackoff: "30s" },
      {
        path: ["initialBackoff"],
        message: "initialBackoff must be less than or equal to maxBackoff",
      },
    ],
    [
      "a backoff multiplier below 1",
      { backoffMultiplier: 0.5 },
      { path: ["backoffMultiplier"], message: "must be greater than or equal to 1" },
    ],
    [
      "negative retries",
      { maxRetries: -1 },
      {
        path: ["maxRetries"],
        message:
          "must be greater than or equal to 0 and less than or equal to 10 (write 0 by omitting retryPolicy)",
      },
    ],
    [
      "0 retries, which the Platform stores as no retry policy",
      { maxRetries: 0 },
      {
        path: ["maxRetries"],
        message: "maxRetries must not be 0; omit retryPolicy to disable retries",
      },
    ],
  ])("rejects %s", (_name, policy, issue) => {
    expect(issuesOf(policy)).toEqual([issue]);
  });
});

describe("ConcurrencyPolicySchema", () => {
  test.each([
    [1, true],
    [1000, true],
    [0, false],
    [1001, false],
  ])("maxConcurrentExecutions %d → %s", (maxConcurrentExecutions, expected) => {
    expect(ConcurrencyPolicySchema.safeParse({ maxConcurrentExecutions }).success).toBe(expected);
  });
});
