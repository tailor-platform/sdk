import { FunctionExecution_Status } from "@tailor-platform/tailor-proto/function_resource_pb";
import { describe, expect, test } from "vitest";
import { matchesStatusFilter } from "#/cli/test-helpers/status-filter";
import {
  activeFunctionExecutionFilter,
  isFunctionExecutionTerminalStatus,
} from "./function-execution";

const allStatuses = Object.values(FunctionExecution_Status).filter(
  (value): value is FunctionExecution_Status => typeof value === "number",
);

describe("activeFunctionExecutionFilter", () => {
  test.each(allStatuses.map((status) => [FunctionExecution_Status[status], status] as const))(
    "%s is matched exactly when it is not terminal",
    (_name, status) => {
      expect(matchesStatusFilter(activeFunctionExecutionFilter(), status)).toBe(
        !isFunctionExecutionTerminalStatus(status),
      );
    },
  );

  test("keeps a status newer than the stubs, which counts as not terminal", () => {
    expect(matchesStatusFilter(activeFunctionExecutionFilter(), 99)).toBe(true);
  });
});
