import { create } from "@bufbuild/protobuf";
import {
  Condition_Operator,
  ConditionSchema,
  FilterSchema,
} from "@tailor-platform/tailor-proto/resource_pb";
import type { Filter } from "@tailor-platform/tailor-proto/resource_pb";

/**
 * Filter that matches the rows whose status is none of the given statuses.
 * Listing the statuses to leave out keeps a status the platform adds later in the result.
 * @param statuses - Status enum values to leave out
 * @returns Filter on the status field
 */
export function statusNotInFilter(statuses: readonly number[]): Filter {
  return create(FilterSchema, {
    and: statuses.map((value) =>
      create(FilterSchema, {
        condition: create(ConditionSchema, {
          field: "status",
          operator: Condition_Operator.NE,
          value: { kind: { case: "numberValue", value } },
        }),
      }),
    ),
  });
}
