import { durationToSeconds } from "@tailor-platform/shared/workflow-policy";
import type { RetryPolicy } from "#/types/workflow.generated";
import type { MessageInitShape } from "@bufbuild/protobuf";
import type { DurationSchema } from "@bufbuild/protobuf/wkt";
import type { RetryPolicySchema } from "@tailor-platform/tailor-proto/workflow_resource_pb";

/**
 * The Duration a workflow duration string (`500ms`, `1s`, `1m`) stands for.
 * @param duration - A validated duration string
 * @returns The duration
 */
function durationMessage(duration: string): MessageInitShape<typeof DurationSchema> {
  const ms = Math.round((durationToSeconds(duration) ?? 0) * 1000);
  return { seconds: BigInt(Math.floor(ms / 1000)), nanos: (ms % 1000) * 1_000_000 };
}

/**
 * The retry policy deploy sends for a workflow's retry policy.
 * @param policy - Parsed retry policy
 * @returns The retry policy message
 */
export function retryPolicyMessage(
  policy: RetryPolicy,
): MessageInitShape<typeof RetryPolicySchema> {
  return {
    maxRetries: policy.maxRetries,
    initialBackoff: durationMessage(policy.initialBackoff),
    maxBackoff: durationMessage(policy.maxBackoff),
    backoffMultiplier: policy.backoffMultiplier,
  };
}
