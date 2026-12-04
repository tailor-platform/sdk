import { DURATION_UNITS } from "@tailor-platform/shared/workflow-policy";
import {
  CreateWorkflowJobFunctionExecutionPolicyRequestSchema,
  CreateWorkflowJobFunctionRequestSchema,
  CreateWorkflowRequestSchema,
} from "@tailor-platform/tailor-proto/workflow_pb";
import { ConcurrencyPolicySchema as ConcurrencyPolicyProtoSchema } from "@tailor-platform/tailor-proto/workflow_resource_pb";
import { z } from "zod";
import { addRequestFieldIssues, withRequestFieldRules } from "#/parser/proto-rules";
import { functionSchema, requestStringSchema } from "../common";
import { retryPolicyMessage } from "./retry-policy";

export const WorkflowJobSchema = z.strictObject({
  name: requestStringSchema(CreateWorkflowJobFunctionRequestSchema.field.jobFunctionName).describe(
    "Job name (must be unique across the project). Must be 3 to 63 lowercase letters, digits, or hyphens, starting and ending with a letter or digit.",
  ),
  start: functionSchema.describe("Start function that initiates the job"),
  body: functionSchema.describe("Job implementation function"),
  publishEvents: z
    .boolean()
    .optional()
    .describe("Enable publishing job execution events for this job"),
});

const durationSchema = z.templateLiteral([z.number().int().positive(), z.enum(DURATION_UNITS)]);

const RETRY_POLICY_RULE_KEYS: Readonly<Record<string, string>> = {
  backoff_consistency: "initialBackoff",
};

// maxRetries is the policy's only int32 field.
const RETRY_POLICY_RULE_HINTS: Readonly<Record<string, string>> = {
  "int32.gte_lte": "write 0 by omitting retryPolicy",
};

export const RetryPolicySchema = z
  .strictObject({
    maxRetries: z
      .number()
      .int()
      // The Platform stores 0 retries as no retry policy at all.
      .refine((retries) => retries !== 0, {
        message: "maxRetries must not be 0; omit retryPolicy to disable retries",
      })
      .describe("Maximum number of retries (1-10)"),
    initialBackoff: durationSchema.describe(
      "Initial backoff duration (e.g., '1s', '500ms', '1m', max 1h)",
    ),
    maxBackoff: durationSchema.describe("Maximum backoff duration (e.g., '30s', '5m', max 24h)"),
    backoffMultiplier: z.number().describe("Backoff multiplier (>= 1)"),
  })
  .superRefine((policy, ctx) => {
    addRequestFieldIssues(ctx, policy, {
      field: [CreateWorkflowRequestSchema.field.retryPolicy],
      toFieldValue: retryPolicyMessage,
      ruleKeys: RETRY_POLICY_RULE_KEYS,
      hints: RETRY_POLICY_RULE_HINTS,
    });
  });

export const ConcurrencyPolicySchema = z.strictObject({
  maxConcurrentExecutions: withRequestFieldRules(z.number().int(), [
    ConcurrencyPolicyProtoSchema.field.maxConcurrentExecutions,
  ]).describe("Maximum number of concurrent executions (1-1000)"),
});

export const ExecutionPolicyNameSchema = requestStringSchema(
  CreateWorkflowJobFunctionExecutionPolicyRequestSchema.field.executionPolicyName,
).describe("Workspace-unique execution policy name embedded in the resource TRN");

export const ExecutionPolicyKeySchema = requestStringSchema(
  CreateWorkflowJobFunctionExecutionPolicyRequestSchema.field.executionPolicyKey,
).describe("Execution policy key passed to execJobFunction's executionPolicyKey option");

export const WorkflowJobFunctionExecutionPolicySchema = z.strictObject({
  name: ExecutionPolicyNameSchema,
  key: ExecutionPolicyKeySchema,
  concurrencyPolicy: ConcurrencyPolicySchema.optional().describe(
    "Optional per-key concurrency cap for job function dispatches matching this policy",
  ),
});

export const WorkflowSchema = z.strictObject({
  name: requestStringSchema(CreateWorkflowRequestSchema.field.workflowName).describe(
    "Workflow name. Must be 3 to 63 lowercase letters, digits, or hyphens, starting and ending with a letter or digit.",
  ),
  mainJob: WorkflowJobSchema.describe("Main job that starts the workflow"),
  retryPolicy: RetryPolicySchema.optional().describe("Retry policy for the workflow"),
  concurrencyPolicy: ConcurrencyPolicySchema.optional().describe(
    "Concurrency policy for the workflow",
  ),
  publishEvents: z
    .boolean()
    .optional()
    .describe("Enable publishing workflow execution events for this workflow"),
});
