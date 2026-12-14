import { assertType, describe, test } from "vitest";
import { type GetMachineUserTokenOptions } from "./token";

describe("getMachineUserToken API types", () => {
  test("does not expose machine user source tracking", () => {
    assertType<GetMachineUserTokenOptions>({
      name: "manager-bot",
    });

    assertType<GetMachineUserTokenOptions>({
      name: "manager-bot",
      // @ts-expect-error - source tracking is internal to CLI commands
      nameSource: "option",
    });
  });
});
