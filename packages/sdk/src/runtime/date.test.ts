import { afterEach, describe, expect, expectTypeOf, test, vi } from "vitest";
import { createResolver } from "#/configure/services/resolver/resolver";
import { t } from "#/configure/types/type";
import { ResolverSchema } from "#/parser/service/resolver/schema";
import { valueRepresentationOf, hasValueRepresentationFields, serializeDateFields } from "./date";
import { parseDateFields, parseInputFields } from "./field-parse";
import { Temporal } from "./temporal";
import type { DateFieldOptions } from "#/configure/types/field.types";
import type { output } from "#/types/helpers";

const parse = (field: ReturnType<typeof t.object>, value: unknown) =>
  field.parse({ value, data: value, invoker: null });

describe("Date representation", () => {
  test("infers Date only when opted in, preserving arrays and optional fields", () => {
    const plain = t.date();
    const explicit = t.date({ as: "string" });
    const date = t.date({ as: "date" });
    const optional = t.date({ as: "date", optional: true });
    const array = t.date({ as: "date", array: true, optional: true });
    const temporal = t.date({ as: "temporal" });
    expectTypeOf<output<typeof plain>>().toEqualTypeOf<string>();
    expectTypeOf<output<typeof explicit>>().toEqualTypeOf<string>();
    expectTypeOf<output<typeof date>>().toEqualTypeOf<Date>();
    expectTypeOf<output<typeof optional>>().toEqualTypeOf<Date | null>();
    expectTypeOf<output<typeof array>>().toEqualTypeOf<Date[] | null>();
    expectTypeOf<output<typeof temporal>>().toEqualTypeOf<Temporal.PlainDate>();
    const dynamic = (options: DateFieldOptions) => t.date(options);
    expectTypeOf<output<ReturnType<typeof dynamic>>>().toEqualTypeOf<
      string | Date | Temporal.PlainDate
    >();
    expect(plain.metadata.as).toBe("default");
    expect(explicit.metadata.as).toBe("string");
    expect(date.metadata.as).toBe("date");
    expect(temporal.metadata.as).toBe("temporal");
  });

  test("converts nested input before field and parent validation without mutating it", () => {
    const validateDate = vi.fn(({ value }: { value: Date }) => {
      expect(value).toBeInstanceOf(Date);
    });
    const date = t.date({ as: "date" }).description("Day").validate(validateDate);
    const schema = t
      .object({
        rows: t
          .object(
            {
              date,
              dates: t.date({ as: "date", array: true }),
              absent: t.date({ as: "date", optional: true }),
              plain: t.date(),
            },
            { array: true },
          )
          .validate(({ value }) => {
            expectTypeOf(value[0]!.date).toEqualTypeOf<Date>();
            expect(value[0]?.date).toBeInstanceOf(Date);
          }),
      })
      .description("Rows");
    const input = {
      rows: [
        {
          date: "2024-02-29",
          dates: ["0000-01-01", "0099-12-31"],
          absent: null,
          plain: "2026-09-07",
        },
      ],
    };
    const expected = {
      rows: [
        {
          date: new Date("2024-02-29"),
          dates: [new Date("0000-01-01"), new Date("0099-12-31")],
          absent: null,
          plain: "2026-09-07",
        },
      ],
    };
    expect(parse(schema, input)).toEqual({ value: expected });
    expect(
      parseInputFields({ fields: schema.fields, value: input, data: input, invoker: null }),
    ).toEqual({ value: expected });
    expect(validateDate).toHaveBeenCalledWith({ value: new Date("2024-02-29") });
    expect(input.rows[0]?.date).toBe("2024-02-29");
    expect(serializeDateFields(schema, expected)).toEqual(input);
    expect(expected.rows[0]?.date).toBeInstanceOf(Date);
  });

  test.each([
    "2023-02-29",
    "2026-02-30",
    "2026-13-01",
    "2026-00-01",
    "2026-01-00",
    "2026-04-31",
    "invalid",
    "2026-09-07T00:00:00Z",
  ])("rejects invalid date input %s with a nested path", (value) => {
    const schema = t.object({
      rows: t.object({ date: t.date({ as: "date" }) }, { array: true }),
    });
    expect(parse(schema, { rows: [{ date: value }] })).toMatchObject({
      issues: [{ path: ["rows", "[0]", "date"] }],
    });
  });

  test("preserves the existing string format validation", () => {
    const field = t.date();
    expect(field.parse({ value: "2026-02-30", data: {}, invoker: null })).toEqual({
      value: "2026-02-30",
    });
  });

  test("collects invalid calendar dates before running custom validators", () => {
    const validate = vi.fn();
    const schema = t
      .object({ dates: t.date({ as: "date", array: true }).validate(validate) })
      .validate(validate);
    expect(parse(schema, { dates: ["2023-02-29", "2026-04-31"] })).toMatchObject({
      issues: [{ path: ["dates", "[0]"] }, { path: ["dates", "[1]"] }],
    });
    expect(validate).not.toHaveBeenCalled();
  });

  test.each([null, undefined])("preserves optional input and output %s", (value) => {
    const field = t.date({ as: "date", optional: true });
    expect(field.parse({ value, data: {}, invoker: null })).toEqual({ value: null });
    expect(serializeDateFields(field, value)).toBe(value);
  });

  test("formats the UTC calendar date and pads four-digit years", () => {
    const field = t.date({ as: "date", array: true });
    expect(
      serializeDateFields(field, [
        new Date("2026-09-07T00:00:00+09:00"),
        new Date("0099-01-02"),
        new Date("0000-02-29"),
        new Date("9999-12-31"),
      ]),
    ).toEqual(["2026-09-06", "0099-01-02", "0000-02-29", "9999-12-31"]);
  });

  test.each([
    [new Date(NaN), "an invalid Date"],
    [new Date("+010000-01-01"), "year 10000"],
    [new Date("-000001-01-01"), "year -1"],
  ])("rejects unrepresentable Date output %s", (value, received) => {
    const schema = t.object({ dates: t.date({ as: "date", array: true }) });
    expect(() => serializeDateFields(schema, { dates: [value] })).toThrow(
      `Invalid date at dates[0]: Expected a Date with a 4-digit year (0000-9999), but received ${received}`,
    );
  });

  test("rejects strings returned for a Date representation", () => {
    expect(() => serializeDateFields(t.date({ as: "date" }), "2026-09-07")).toThrow(
      'Expected a Date instance at the top-level value, but received a string ("2026-09-07")',
    );
  });

  test.each([
    [42, "a number (42)"],
    [true, "a boolean (true)"],
    [{}, "an object"],
    [[1, "a"], "an array of number/string"],
    [[], "an empty array"],
  ])("describes non-Date output %s in the type mismatch message", (value, described) => {
    expect(() => serializeDateFields(t.date({ as: "date" }), value)).toThrow(
      `Expected a Date instance at the top-level value, but received ${described}`,
    );
  });

  test("truncates long strings in the type mismatch message", () => {
    const longString = "a".repeat(200);
    expect(() => serializeDateFields(t.date({ as: "date" }), longString)).toThrow(
      `Expected a Date instance at the top-level value, but received a string ("${"a".repeat(100)}...")`,
    );
  });

  test("describes holes in a sparse array as undefined instead of an empty type list", () => {
    const sparse: unknown[] = Array.from({ length: 3 });
    sparse[0] = 1;
    sparse[2] = 3;
    delete sparse[1];
    expect(() => serializeDateFields(t.date({ as: "date" }), sparse)).toThrow(
      "Expected a Date instance at the top-level value, but received an array of number/undefined",
    );
  });

  test("keeps resolver body types and parsed metadata aligned", () => {
    const resolver = createResolver({
      name: "dateExample",
      operation: "query",
      input: { date: t.date({ as: "date" }) },
      body: ({ input }) => {
        expectTypeOf(input.date).toEqualTypeOf<Date>();
        return { date: input.date };
      },
      output: { date: t.date({ as: "date" }) },
    });
    expect(ResolverSchema.parse(resolver).input?.date?.metadata.as).toBe("date");
    expect(ResolverSchema.parse(resolver).output.fields.date?.metadata.as).toBe("date");
  });
});

describe("Temporal.PlainDate representation", () => {
  test("converts nested input before field and parent validation without mutating it", () => {
    const validateDate = vi.fn(({ value }: { value: Temporal.PlainDate }) => {
      expect(value).toBeInstanceOf(Temporal.PlainDate);
    });
    const date = t.date({ as: "temporal" }).description("Day").validate(validateDate);
    const schema = t
      .object({
        rows: t
          .object(
            {
              date,
              dates: t.date({ as: "temporal", array: true }),
              absent: t.date({ as: "temporal", optional: true }),
              plain: t.date(),
            },
            { array: true },
          )
          .validate(({ value }) => {
            expectTypeOf(value[0]!.date).toEqualTypeOf<Temporal.PlainDate>();
            expect(value[0]?.date).toBeInstanceOf(Temporal.PlainDate);
          }),
      })
      .description("Rows");
    const input = {
      rows: [
        {
          date: "2024-02-29",
          dates: ["0000-01-01", "0099-12-31"],
          absent: null,
          plain: "2026-09-07",
        },
      ],
    };
    const expected = {
      rows: [
        {
          date: Temporal.PlainDate.from("2024-02-29"),
          dates: [Temporal.PlainDate.from("0000-01-01"), Temporal.PlainDate.from("0099-12-31")],
          absent: null,
          plain: "2026-09-07",
        },
      ],
    };
    expect(parse(schema, input)).toEqual({ value: expected });
    expect(
      parseInputFields({ fields: schema.fields, value: input, data: input, invoker: null }),
    ).toEqual({ value: expected });
    expect(validateDate).toHaveBeenCalledWith({ value: Temporal.PlainDate.from("2024-02-29") });
    expect(input.rows[0]?.date).toBe("2024-02-29");
    expect(serializeDateFields(schema, expected)).toEqual(input);
    expect(expected.rows[0]?.date).toBeInstanceOf(Temporal.PlainDate);
  });

  test.each([
    "2023-02-29",
    "2026-02-30",
    "2026-13-01",
    "2026-00-01",
    "2026-01-00",
    "2026-04-31",
    "invalid",
    "2026-09-07T00:00:00Z",
    // Temporal.PlainDate.from accepts these ISO 8601 forms, but they aren't
    // the canonical YYYY-MM-DD wire format: an extended year would parse
    // successfully here and only fail later, when serializing an unchanged
    // value back out; a calendar annotation would silently normalize away.
    "+010000-01-01",
    "-000001-01-01",
    "2026-09-07[u-ca=hebrew]",
  ])("rejects invalid date input %s with a nested path", (value) => {
    const schema = t.object({
      rows: t.object({ date: t.date({ as: "temporal" }) }, { array: true }),
    });
    expect(parse(schema, { rows: [{ date: value }] })).toMatchObject({
      issues: [{ path: ["rows", "[0]", "date"] }],
    });
  });

  test("collects invalid calendar dates before running custom validators", () => {
    const validate = vi.fn();
    const schema = t
      .object({ dates: t.date({ as: "temporal", array: true }).validate(validate) })
      .validate(validate);
    expect(parse(schema, { dates: ["2023-02-29", "2026-04-31"] })).toMatchObject({
      issues: [{ path: ["dates", "[0]"] }, { path: ["dates", "[1]"] }],
    });
    expect(validate).not.toHaveBeenCalled();
  });

  test("surfaces a missing Temporal global instead of reporting an invalid date", () => {
    vi.stubGlobal("Temporal", undefined);
    try {
      const schema = t.object({ date: t.date({ as: "temporal" }) });
      expect(() => parse(schema, { date: "2026-09-07" })).toThrow(ReferenceError);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test.each([null, undefined])("preserves optional input and output %s", (value) => {
    const field = t.date({ as: "temporal", optional: true });
    expect(field.parse({ value, data: {}, invoker: null })).toEqual({ value: null });
    expect(serializeDateFields(field, value)).toBe(value);
  });

  test("formats using the ISO 8601 calendar, ignoring any other calendar attached", () => {
    const field = t.date({ as: "temporal", array: true });
    expect(
      serializeDateFields(field, [
        Temporal.PlainDate.from("2026-09-07"),
        Temporal.PlainDate.from("0099-01-02"),
        Temporal.PlainDate.from("0000-02-29"),
        Temporal.PlainDate.from("9999-12-31"),
        // Temporal.PlainDate always stores an ISO year/month/day internally;
        // a non-ISO calendar only changes what the `year`/`month`/`day`
        // getters report, not the digits `toString()` serializes.
        Temporal.PlainDate.from("2026-09-07").withCalendar("hebrew"),
      ]),
    ).toEqual(["2026-09-07", "0099-01-02", "0000-02-29", "9999-12-31", "2026-09-07"]);
  });

  test.each([
    ["+010000-01-01", "+010000-01-01"],
    ["-000001-01-01", "-000001-01-01"],
  ])("rejects unrepresentable Temporal.PlainDate output %s", (iso, received) => {
    const schema = t.object({ dates: t.date({ as: "temporal", array: true }) });
    expect(() => serializeDateFields(schema, { dates: [Temporal.PlainDate.from(iso)] })).toThrow(
      `Invalid date at dates[0]: Expected a Temporal.PlainDate with a 4-digit year (0000-9999), but received ${received}`,
    );
  });

  test("rejects strings returned for a Temporal.PlainDate representation", () => {
    expect(() => serializeDateFields(t.date({ as: "temporal" }), "2026-09-07")).toThrow(
      'Expected a Temporal.PlainDate instance at the top-level value, but received a string ("2026-09-07")',
    );
  });

  test("keeps resolver body types and parsed metadata aligned", () => {
    const resolver = createResolver({
      name: "temporalExample",
      operation: "query",
      input: { date: t.date({ as: "temporal" }) },
      body: ({ input }) => {
        expectTypeOf(input.date).toEqualTypeOf<Temporal.PlainDate>();
        return { date: input.date };
      },
      output: { date: t.date({ as: "temporal" }) },
    });
    expect(ResolverSchema.parse(resolver).input?.date?.metadata.as).toBe("temporal");
    expect(ResolverSchema.parse(resolver).output.fields.date?.metadata.as).toBe("temporal");
  });
});

describe("parseDateFields", () => {
  const schema = t.object({
    rows: t.object(
      { day: t.date({ as: "date" }), at: t.datetime({ as: "temporal" }), plain: t.time() },
      { array: true },
    ),
  });

  test("converts Date and Temporal fields the same way as parse", () => {
    const value = { rows: [{ day: "2024-02-29", at: "2024-02-29T15:45:12.123Z", plain: "09:30" }] };
    const result = parseDateFields(schema, { value, data: value, invoker: null });
    expectTypeOf(result).toEqualTypeOf<ReturnType<typeof schema.parse>>();
    expect(result).toEqual({
      value: {
        rows: [
          {
            day: new Date("2024-02-29T00:00:00.000Z"),
            at: Temporal.Instant.from("2024-02-29T15:45:12.123Z"),
            plain: "09:30",
          },
        ],
      },
    });
  });

  test("reports invalid dates as issues", () => {
    const value = { rows: [{ day: "2023-02-29", at: "2024-02-29T15:45:12.123Z", plain: "09:30" }] };
    expect(parseDateFields(schema, { value, data: value, invoker: null }).issues).toEqual([
      {
        message: "Expected a valid calendar date: received 2023-02-29",
        path: ["rows", "[0]", "day"],
      },
    ]);
  });
});

describe("valueRepresentationOf for decimal fields", () => {
  const GATE = "__TAILOR_PLATFORM_BUNDLE_DECIMAL_DEFAULT";

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test("a decimal field following the default converts to Decimal under the decimal default", () => {
    expect(valueRepresentationOf("decimal", "default", "legacy", "decimal")).toBe("decimal");
  });

  test("a decimal field following the default stays a string under the legacy default", () => {
    expect(valueRepresentationOf("decimal", "default", "legacy", "legacy")).toBeUndefined();
  });

  test("an explicit `as` wins over the decimal default", () => {
    expect(valueRepresentationOf("decimal", "string", "legacy", "decimal")).toBeUndefined();
    expect(valueRepresentationOf("decimal", "decimal", "legacy", "legacy")).toBe("decimal");
  });

  test("a decimal field with no `as` stays a string even under the decimal default", () => {
    expect(valueRepresentationOf("decimal", undefined, "legacy", "decimal")).toBeUndefined();
  });

  test("reads the decimal default from the bundle gate when none is passed", () => {
    vi.stubEnv(GATE, "decimal");
    expect(valueRepresentationOf("decimal", "default")).toBe("decimal");
    vi.stubEnv(GATE, "");
    expect(valueRepresentationOf("decimal", "default")).toBeUndefined();
  });
});

describe("valueRepresentationOf", () => {
  const GATE = "__TAILOR_PLATFORM_BUNDLE_DATE_DEFAULT";

  test("a field following the default converts to the effective default representation", () => {
    expect(valueRepresentationOf("date", "default", "temporal")).toBe("temporal");
    expect(valueRepresentationOf("datetime", "default", "temporal")).toBe("temporal");
    expect(valueRepresentationOf("time", "default", "temporal")).toBe("temporal");
  });

  test("a field following the default stays a string under the legacy default", () => {
    expect(valueRepresentationOf("date", "default", "legacy")).toBeUndefined();
  });

  test("a field following the default converts to Date under the date default", () => {
    expect(valueRepresentationOf("date", "default", "date")).toBe("date");
    expect(valueRepresentationOf("datetime", "default", "date")).toBe("date");
    expect(valueRepresentationOf("time", "default", "date")).toBe("date");
  });

  test("an explicit `as` wins over the effective default", () => {
    expect(valueRepresentationOf("date", "string", "temporal")).toBeUndefined();
    expect(valueRepresentationOf("date", "date", "temporal")).toBe("date");
    expect(valueRepresentationOf("date", "temporal", "legacy")).toBe("temporal");
  });

  test("fields of other types never convert", () => {
    expect(valueRepresentationOf("string", "default", "temporal")).toBeUndefined();
    expect(valueRepresentationOf("nested", "temporal", "temporal")).toBeUndefined();
  });

  test("without an explicit default it reads the bundle gate at call time", () => {
    const previous = process.env[GATE];
    try {
      delete process.env[GATE];
      expect(valueRepresentationOf("date", "default")).toBeUndefined();
      process.env[GATE] = "temporal";
      expect(valueRepresentationOf("date", "default")).toBe("temporal");
      process.env[GATE] = "date";
      expect(valueRepresentationOf("date", "default")).toBe("date");
    } finally {
      if (previous === undefined) delete process.env[GATE];
      else process.env[GATE] = previous;
    }
  });
});

describe("hasValueRepresentationFields with a date default", () => {
  test("counts fields following a temporal default as Temporal fields", () => {
    const field = t.object({ day: t.date() });
    expect(hasValueRepresentationFields(field, "temporal", "temporal")).toBe(true);
    expect(hasValueRepresentationFields(field, "date", "temporal")).toBe(false);
    expect(hasValueRepresentationFields(field, undefined, "legacy")).toBe(false);
  });
});
