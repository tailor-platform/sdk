import { afterEach, describe, expect, expectTypeOf, test, vi } from "vitest";
import {
  readBooleanEnv,
  readPositiveIntEnv,
  readRawEnv,
  readStringEnv,
  resolveProfileName,
} from "./env-vars";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("CLI environment variable accessors", () => {
  test("reads a string variable, counting an empty value as unset", () => {
    expect(readStringEnv("TAILOR_PLATFORM_PROFILE", { TAILOR_PLATFORM_PROFILE: "dev" })).toBe(
      "dev",
    );
    expect(readStringEnv("TAILOR_PLATFORM_PROFILE", { TAILOR_PLATFORM_PROFILE: "" })).toBe(
      undefined,
    );
    expect(readStringEnv("TAILOR_BUILD_OUTPUT_DIR", {})).toBe(".tailor");
    expect(readStringEnv("TAILOR_BUILD_OUTPUT_DIR", { TAILOR_BUILD_OUTPUT_DIR: "" })).toBe(
      ".tailor",
    );
  });

  test("reads a boolean variable, falling back to its default for an unset or unknown value", () => {
    expect(readBooleanEnv("TAILOR_NOTIFICATION_BANNER", {})).toBe(true);
    expect(
      readBooleanEnv("TAILOR_NOTIFICATION_BANNER", { TAILOR_NOTIFICATION_BANNER: "off" }),
    ).toBe(false);
    expect(
      readBooleanEnv("TAILOR_NOTIFICATION_BANNER", { TAILOR_NOTIFICATION_BANNER: "maybe" }),
    ).toBe(true);
    expect(readBooleanEnv("TAILOR_CRASH_REPORTS_REMOTE", {})).toBe(false);
  });

  test("reads a positive integer variable, falling back to its default", () => {
    expect(readPositiveIntEnv("TAILOR_APPLY_CONCURRENCY", {})).toBe(16);
    expect(readPositiveIntEnv("TAILOR_APPLY_CONCURRENCY", { TAILOR_APPLY_CONCURRENCY: "0" })).toBe(
      16,
    );
    expect(
      readPositiveIntEnv("TAILOR_BUNDLE_CONCURRENCY", { TAILOR_BUNDLE_CONCURRENCY: "4" }),
    ).toBe(4);
    expect(readPositiveIntEnv("TAILOR_BUNDLE_CONCURRENCY", {})).toBe(undefined);
  });

  test("types a result as possibly undefined only for a variable without a default", () => {
    expectTypeOf(readStringEnv("TAILOR_PLATFORM_PROFILE")).toEqualTypeOf<string | undefined>();
    expectTypeOf(readStringEnv("TAILOR_BUILD_OUTPUT_DIR")).toEqualTypeOf<string>();
    expectTypeOf(readPositiveIntEnv("TAILOR_BUNDLE_CONCURRENCY")).toEqualTypeOf<
      number | undefined
    >();
    expectTypeOf(readPositiveIntEnv("TAILOR_APPLY_CONCURRENCY")).toEqualTypeOf<number>();
  });

  test("reads a raw value exactly as set", () => {
    expect(readRawEnv("TAILOR_JSON_OUTPUT", { TAILOR_JSON_OUTPUT: "" })).toBe("");
    expect(readRawEnv("TAILOR_JSON_OUTPUT", {})).toBe(undefined);
  });

  test.each([
    { explicit: "cli", env: "env", expected: "cli" },
    { explicit: "", env: "env", expected: "env" },
    { explicit: undefined, env: "env", expected: "env" },
    { explicit: undefined, env: "", expected: undefined },
  ])(
    "resolves profile $expected from explicit $explicit and TAILOR_PLATFORM_PROFILE=$env",
    ({ explicit, env, expected }) => {
      vi.stubEnv("TAILOR_PLATFORM_PROFILE", env);
      expect(resolveProfileName(explicit)).toBe(expected);
    },
  );
});

function rejectsMismatchedKinds() {
  // @ts-expect-error a boolean variable has no string accessor
  readStringEnv("TAILOR_NOTIFICATION_BANNER");
  // @ts-expect-error a string variable has no boolean accessor
  readBooleanEnv("TAILOR_PLATFORM_PROFILE");
  // @ts-expect-error an unregistered name
  readRawEnv("TAILOR_UNKNOWN");
}
void rejectsMismatchedKinds;
