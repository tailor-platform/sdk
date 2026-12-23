import { Condition_Operator } from "@tailor-platform/tailor-proto/resource_pb";
import { internalError } from "#/cli/errors/errors";
import type { MessageInitShape } from "@bufbuild/protobuf";
import type { FilterSchema } from "@tailor-platform/tailor-proto/resource_pb";

/**
 * Check a status against a filter the way the platform does, for the status conditions the SDK sends.
 * Conditions on other fields are left to the caller and count as matching.
 * @param filter - Filter of a list request, if the request has one
 * @param status - Status enum value of a row
 * @returns True if the row is in the result
 */
export function matchesStatusFilter(
  filter: MessageInitShape<typeof FilterSchema> | undefined,
  status: number,
): boolean {
  if (!filter) return true;
  const { condition } = filter;
  if (condition) {
    if (condition.field !== "status") return true;
    const kind = condition.value?.kind;
    if (condition.operator !== Condition_Operator.NE || kind?.case !== "numberValue") {
      throw internalError("Unsupported status condition");
    }
    return status !== kind.value;
  }
  if (filter.or?.length) throw internalError("Unsupported status condition");
  return (filter.and ?? []).every((item) => matchesStatusFilter(item, status));
}
