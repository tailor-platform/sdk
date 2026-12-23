import { Condition_Operator } from "@tailor-platform/tailor-proto/resource_pb";
import { describe, expect, test } from "vitest";
import { statusNotInFilter } from "#/cli/platform/status-filter";

describe("statusNotInFilter", () => {
  test("requires the status to differ from every given status", () => {
    const filter = statusNotInFilter([4, 5, 8]);

    expect(
      filter.and.map(({ condition }) => [
        condition?.field,
        condition?.operator,
        condition?.value?.kind.value,
      ]),
    ).toEqual([
      ["status", Condition_Operator.NE, 4],
      ["status", Condition_Operator.NE, 5],
      ["status", Condition_Operator.NE, 8],
    ]);
  });
});
