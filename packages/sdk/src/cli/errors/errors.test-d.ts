import { assertType, describe, test } from "vitest";
import type { CLIError } from "./errors";

type CLIErrorCodeOption = Parameters<typeof CLIError>[0]["code"];

describe("CLIError codes", () => {
  test("reject a code the registry does not list", () => {
    // @ts-expect-error `NOT_A_REGISTERED_CODE` is not in `cliErrorCodes`
    assertType<CLIErrorCodeOption>("NOT_A_REGISTERED_CODE");
  });

  test("reject comparing a thrown code with an unregistered one", () => {
    const isUnregistered = (error: CLIError) =>
      // @ts-expect-error `NOT_A_REGISTERED_CODE` is not in `cliErrorCodes`
      error.code === "NOT_A_REGISTERED_CODE";
    assertType<(error: CLIError) => boolean>(isUnregistered);
  });
});
