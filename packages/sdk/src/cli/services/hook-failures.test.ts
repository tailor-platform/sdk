import { describe, expect, test } from "vitest";
import { CLIError } from "#/cli/errors/errors";
import { createHookFailures } from "./hook-failures";
import type { CLIErrorCode } from "#/cli/errors/codes";

const coded = (code: CLIErrorCode) => CLIError({ code, message: code });

describe("createHookFailures", () => {
  test("capture keeps a CLIError and returns the fallback", async () => {
    const failures = createHookFailures();
    const error = coded("CONFIG_INVALID");

    const result = failures.capture(() => {
      throw error;
    }, null);

    expect(result).toBeNull();
    await expect(failures.run(async () => "built")).rejects.toBe(error);
  });

  test("capture rethrows an error that is not a CLIError", async () => {
    const failures = createHookFailures();
    const error = new TypeError("boom");

    expect(() =>
      failures.capture(() => {
        throw error;
      }, null),
    ).toThrow(error);
    await expect(failures.run(async () => "built")).resolves.toBe("built");
  });

  test("throws the first recorded failure", async () => {
    const failures = createHookFailures();
    const first = coded("CONFIG_INVALID");
    failures.record(first);
    failures.record(coded("DEFINITION_INVALID"));

    await expect(failures.run(async () => "built")).rejects.toBe(first);
  });

  test("a rejecting build surfaces the recorded CLIError instead of the build error", async () => {
    const failures = createHookFailures();
    const error = coded("CONFIG_INVALID");

    await expect(
      failures.run(async () => {
        failures.record(error);
        throw new TypeError("build failed");
      }),
    ).rejects.toBe(error);
  });

  test("a rejecting build with nothing recorded rethrows the build error", async () => {
    const failures = createHookFailures();
    const buildError = new TypeError("build failed");

    await expect(
      failures.run(async () => {
        throw buildError;
      }),
    ).rejects.toBe(buildError);
  });
});
