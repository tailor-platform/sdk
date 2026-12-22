import { describe, expect, expectTypeOf, test } from "vitest";
import { z } from "zod";
import { formatIssues, parseOptions, signalOption, uuidOption } from "./parse-options";

describe("parseOptions", () => {
  test("returns the transformed schema output", () => {
    const schema = z.strictObject({ value: z.string().transform((value) => value.length) });

    const result = parseOptions(schema, { value: "tailor" });

    expect(result).toEqual({ value: 6 });
    expectTypeOf(result).toEqualTypeOf<{ value: number }>();
  });

  test("throws a single validation issue message as-is", () => {
    const schema = z.strictObject({ value: z.string().min(1, "value is required") });

    expect(() => parseOptions(schema, { value: "" })).toThrow(/^value is required$/);
  });

  test("reports invalid options as OPTIONS_INVALID with the issues in context", () => {
    const schema = z.strictObject({ value: z.string().min(1, "value is required") });

    expect(() => parseOptions(schema, { value: "" })).toThrow(
      expect.objectContaining({
        code: "OPTIONS_INVALID",
        context: { issues: [{ path: ["value"], message: "value is required" }] },
      }),
    );
  });

  test("throws every validation issue message", () => {
    const schema = z.strictObject({
      first: z.string().min(1, "first issue"),
      second: z.string().min(1, "second issue"),
    });

    expect(() => parseOptions(schema, { first: "", second: "" })).toThrow(
      /^first issue; second issue$/,
    );
  });
});

describe("formatIssues", () => {
  test("falls back to a generic message when there are no issues", () => {
    expect(formatIssues([])).toBe("Invalid options");
  });
});

describe("uuidOption", () => {
  test("rejects a value that is not a UUID, naming the option beside its flag", () => {
    const schema = z.strictObject({ folderId: uuidOption("folderId", "folder-id") });

    expect(() => parseOptions(schema, { folderId: "folder" })).toThrow(
      /^`folderId` \/ `--folder-id` must be a valid UUID$/,
    );
    expect(parseOptions(schema, { folderId: "12345678-1234-4abc-8def-123456789012" })).toEqual({
      folderId: "12345678-1234-4abc-8def-123456789012",
    });
  });
});

describe("signalOption", () => {
  test("rejects a value that is not an AbortSignal, naming the option", () => {
    const schema = z.strictObject({ signal: signalOption() });

    expect(() => parseOptions(schema, { signal: {} as AbortSignal })).toThrow(
      /^`signal` must be an AbortSignal$/,
    );
  });
});
