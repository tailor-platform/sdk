import { aroundEach, describe, expect, test } from "vitest";
import { tempCwd } from "#/cli/shared/test-helpers/temp-cwd";
import { injectMocks } from "#/vitest/mock";
import { bundleRunnableResolver, resolverBundleModes } from "./test-helpers/resolver-bundle";

describe("resolver Date representation bundles", () => {
  aroundEach(async (runTest) => {
    using _mocks = injectMocks(globalThis);
    await runTest();
  });

  test.each(resolverBundleModes)("converts dates through %s", async (mode) => {
    using tmp = tempCwd("sdk-date-representation-");
    const source = `
      import { createResolver, t } from "@tailor-platform/sdk";
      import { Temporal } from "@tailor-platform/sdk/runtime";
      const date = t.date({ as: "date" }).validate(({ value }) =>
        value instanceof Date ? undefined : "Expected Date in validator"
      );
      const fields = {
        rows: t.object({
          day: date,
          dates: t.date({ as: "date", array: true }),
          absent: t.date({ as: "date", optional: true }),
          at: t.datetime({ as: "date" }),
          times: t.time({ as: "date", array: true }),
          absentAt: t.datetime({ as: "date", optional: true }),
          absentTime: t.time({ as: "date", optional: true }),
          plain: t.date(),
        }, { array: true }),
      };
      export default createResolver({
        name: "dateRoundTrip",
        operation: "query",
        input: { ...fields, invalidOutput: t.bool({ optional: true }) },
        body: async ({ input }) => {
          const row = input.rows[0];
          if (!(row.day instanceof Date) || row.day.getUTCHours() !== 0 ||
              !row.dates.every((day) => day instanceof Date) ||
              !(row.at instanceof Date) || !row.times.every((time) => time instanceof Date)) {
            throw new Error("Expected UTC Date input in body");
          }
          if (input.invalidOutput) row.day = new Date(NaN);
          else row.day.setUTCDate(row.day.getUTCDate() + 1);
          row.at.setUTCHours(row.at.getUTCHours() + 1);
          row.times.forEach((time) => time.setUTCMinutes(time.getUTCMinutes() + 1, 59, 999));
          return { rows: input.rows };
        },
        output: fields,
      });
    `;
    const { detected, code, run } = await bundleRunnableResolver({
      mode,
      dir: tmp.dir,
      source,
      inlineSourcemap: true,
    });
    const input = {
      rows: [
        {
          day: "2024-02-29",
          dates: ["0000-02-29", "0099-12-31"],
          absent: null,
          at: "2024-02-29T23:45:12.123+09:00",
          times: ["00:00", "23:59"],
          absentAt: null,
          absentTime: null,
          plain: "2026-09-07",
        },
      ],
    };
    expect(
      detected.inputSchema?.parse({ value: input, data: input, invoker: null }).issues,
    ).toBeUndefined();

    await expect(run(input)).resolves.toEqual({
      rows: [
        {
          ...input.rows[0],
          day: "2024-03-01",
          at: "2024-02-29T15:45:12.123Z",
          times: ["00:01", "00:00"],
        },
      ],
    });
    expect(input.rows[0]?.day).toBe("2024-02-29");
    await expect(run({ rows: [{ ...input.rows[0], day: "2023-02-29" }] })).rejects.toThrow(
      "valid calendar date",
    );
    await expect(run({ ...input, invalidOutput: true })).rejects.toThrow(
      "Invalid date at rows[0].day: Expected a Date with a 4-digit year (0000-9999), but received an invalid Date",
    );
    expect(code).not.toContain("Temporal is unavailable");
  });

  test.each(resolverBundleModes)(
    "leaves date conversion out of %s bundles when no field uses Date or Temporal",
    async (mode) => {
      using tmp = tempCwd("sdk-date-representation-string-");
      const source = `
      import { createResolver, t } from "@tailor-platform/sdk";
      export default createResolver({
        name: "stringDateRoundTrip",
        operation: "query",
        input: { n: t.int() },
        body: async ({ input }) => ({
          n: input.n,
          rows: [{ day: "2024-02-29", at: "2024-02-29T15:45:12.123Z" }],
        }),
        output: {
          n: t.int(),
          rows: t.object({ day: t.date(), at: t.datetime({ as: "string" }) }, { array: true }),
        },
      });
    `;
      const { code, run } = await bundleRunnableResolver({ mode, dir: tmp.dir, source });

      await expect(run({ n: 1 })).resolves.toEqual({
        n: 1,
        rows: [{ day: "2024-02-29", at: "2024-02-29T15:45:12.123Z" }],
      });
      expect(code).not.toContain("the top-level value");
      expect(code).not.toContain("Leap seconds are not supported");
      expect(code).not.toContain("Temporal is unavailable");
      expect(code).not.toContain("4-digit year");
    },
  );

  test.each(resolverBundleModes)(
    "points %s bundles without Date input parsing to parseDateFields",
    async (mode) => {
      using tmp = tempCwd("sdk-date-representation-manual-");
      const source = `
      import { createResolver, t } from "@tailor-platform/sdk";
      import { parseDateFields } from "@tailor-platform/sdk/runtime";
      const payload = t.object({ due: t.date({ as: "date" }) });
      export default createResolver({
        name: "manualDateParse",
        operation: "query",
        input: { day: t.string(), helper: t.bool() },
        body: async ({ input }) => {
          const args = { value: { due: input.day }, data: {}, invoker: null };
          const result = input.helper ? parseDateFields(payload, args) : payload.parse(args);
          return result.value.due instanceof Date;
        },
        output: t.bool(),
      });
    `;
      const { run } = await bundleRunnableResolver({ mode, dir: tmp.dir, source });

      await expect(run({ day: "2024-02-29", helper: true })).resolves.toBe(true);
      await expect(run({ day: "2024-02-29", helper: false })).rejects.toThrow(
        'Parsing fields declared with as: "date" is not included in this bundle. Parse them with parseDateFields, exported by "@tailor-platform/sdk/runtime".',
      );
    },
  );

  test.each(resolverBundleModes)("converts Temporal.PlainDate through %s", async (mode) => {
    using tmp = tempCwd("sdk-date-representation-temporal-");
    const source = `
      import { createResolver, t } from "@tailor-platform/sdk";
      import { Temporal } from "@tailor-platform/sdk/runtime";
      const fields = {
        rows: t.object({
          day: t.date({ as: "temporal" }),
          dates: t.date({ as: "temporal", array: true }),
          absent: t.date({ as: "temporal", optional: true }),
          at: t.datetime({ as: "temporal" }),
          times: t.time({ as: "temporal", array: true }),
          absentAt: t.datetime({ as: "temporal", optional: true }),
          absentTime: t.time({ as: "temporal", optional: true }),
        }, { array: true }),
      };
      export default createResolver({
        name: "temporalDateRoundTrip",
        operation: "query",
        input: { ...fields, invalidOutput: t.bool({ optional: true }) },
        body: async ({ input }) => {
          const row = input.rows[0];
          if (!(row.day instanceof Temporal.PlainDate) ||
              !row.dates.every((day) => day instanceof Temporal.PlainDate) ||
              !(row.at instanceof Temporal.Instant) || !row.times.every((time) => time instanceof Temporal.PlainTime)) {
            throw new Error("Expected Temporal.PlainDate input in body");
          }
          if (input.invalidOutput) row.day = "not-a-plain-date";
          else row.day = row.day.add({ days: 1 });
          row.at = row.at.add({ hours: 1 });
          row.times = row.times.map((time) => time.add({ minutes: 1, seconds: 59, nanoseconds: 999999999 }));
          return { rows: input.rows };
        },
        output: fields,
      });
    `;
    const { detected, code, run } = await bundleRunnableResolver({
      mode,
      dir: tmp.dir,
      source,
      inlineSourcemap: true,
    });
    const input = {
      rows: [
        {
          day: "2024-02-29",
          dates: ["0000-02-29", "0099-12-31"],
          absent: null,
          at: "2024-02-29T23:45:12.123+09:00",
          times: ["00:00", "23:59"],
          absentAt: null,
          absentTime: null,
        },
      ],
    };
    expect(
      detected.inputSchema?.parse({ value: input, data: input, invoker: null }).issues,
    ).toBeUndefined();

    await expect(run(input)).resolves.toEqual({
      rows: [
        {
          ...input.rows[0],
          day: "2024-03-01",
          at: "2024-02-29T15:45:12.123Z",
          times: ["00:01", "00:00"],
        },
      ],
    });
    expect(input.rows[0]?.day).toBe("2024-02-29");
    await expect(run({ rows: [{ ...input.rows[0], day: "2023-02-29" }] })).rejects.toThrow(
      "valid calendar date",
    );
    await expect(run({ ...input, invalidOutput: true })).rejects.toThrow(
      "Expected a Temporal.PlainDate instance at rows[0].day",
    );
    expect(code).not.toContain("Expected a Date with a 4-digit year");
    expect(code).not.toContain("Invalid calendar date");
  });
});
