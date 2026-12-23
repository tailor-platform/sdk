import { create } from "@bufbuild/protobuf";
import {
  Condition_Operator,
  ConditionSchema,
  FilterSchema,
} from "@tailor-platform/tailor-proto/resource_pb";
import { describe, expect, test } from "vitest";
import { matchesStatusFilter } from "./status-filter";

const condition = (operator: Condition_Operator) =>
  create(FilterSchema, {
    condition: create(ConditionSchema, {
      field: "status",
      operator,
      value: { kind: { case: "numberValue", value: 4 } },
    }),
  });

describe("matchesStatusFilter", () => {
  test("treats NE as excluding the given status", () => {
    expect(matchesStatusFilter(condition(Condition_Operator.NE), 4)).toBe(false);
    expect(matchesStatusFilter(condition(Condition_Operator.NE), 5)).toBe(true);
  });

  test("rejects an operator it does not evaluate", () => {
    expect(() => matchesStatusFilter(condition(Condition_Operator.EQ), 4)).toThrow(
      "Unsupported status condition",
    );
  });

  test("rejects an or, which it does not evaluate", () => {
    const filter = create(FilterSchema, { or: [condition(Condition_Operator.NE)] });

    expect(() => matchesStatusFilter(filter, 4)).toThrow("Unsupported status condition");
  });
});
