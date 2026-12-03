import { describe, expect, test } from "vitest";
import { builtSdkDiagnostics } from "#/cli/shared/test-helpers/consumer-project";

type App = { name: string; defaultDateRepresentation?: "temporal" | "date" };

function registryFile(app: App): string {
  return `declare module "@tailor-platform/sdk" {\n  interface DateRepresentationRegistry {\n    ${JSON.stringify(app.name)}: ${JSON.stringify(app.defaultDateRepresentation ?? "unset")};\n  }\n}\n\nexport {};\n`;
}

const passthroughResolver = `
import { createResolver, t } from "@tailor-platform/sdk";

export default createResolver({
  name: "passthrough",
  operation: "query",
  input: { day: t.date() },
  output: t.date(),
  body: async ({ input }) => input.day,
});
`;

function diagnosticsFor(apps: App[], probe: string): string[] {
  return builtSdkDiagnostics({
    ...Object.fromEntries(
      apps.map((app, index) => [`apps/${index}-${app.name}/tailor.d.ts`, registryFile(app)]),
    ),
    "passthrough.ts": passthroughResolver,
    "probe.ts": probe,
  });
}

const temporalProbe = `
import { t, type output } from "@tailor-platform/sdk";
import type { Temporal } from "@tailor-platform/sdk/runtime";
const field = t.date();
declare const day: output<typeof field>;
export const asTemporal: Temporal.PlainDate = day;
`;

const dateProbe = `
import { t, type output } from "@tailor-platform/sdk";
const field = t.date();
declare const day: output<typeof field>;
export const asDate: Date = day;
`;

const explicitAsProbe = `
import { t } from "@tailor-platform/sdk";
export const day = t.date({ as: "date" });
export const at = t.datetime({ as: "temporal" });
export const time = t.time({ as: "string" });
export const optionalDay = t.date({ as: "temporal", optional: true });
`;

const bareDateTimeProbe = `
import { t } from "@tailor-platform/sdk";
export const at = t.datetime();
export const time = t.time();
`;

const stringProbe = `
import { t, type output } from "@tailor-platform/sdk";
const field = t.date();
declare const day: output<typeof field>;
export const asString: string = day;
`;

// Each case compiles the SDK entry through the TypeScript API, which takes seconds under load.
describe("DateRepresentationRegistry through the public package entry", { timeout: 60_000 }, () => {
  test("one app set to temporal types t.date() as Temporal.PlainDate", () => {
    const diagnostics = diagnosticsFor(
      [{ name: "shop", defaultDateRepresentation: "temporal" }],
      temporalProbe,
    );
    expect(diagnostics).toEqual([]);
  });

  test("one app set to date types t.date() as Date", () => {
    expect(
      diagnosticsFor([{ name: "shop", defaultDateRepresentation: "date" }], dateProbe),
    ).toEqual([]);
  });

  test("one unset app keeps t.date() as a string", () => {
    expect(diagnosticsFor([{ name: "shop" }], stringProbe)).toEqual([]);
    const mismatch = diagnosticsFor([{ name: "shop" }], temporalProbe);
    expect(mismatch).toHaveLength(1);
    expect(mismatch[0]).toContain("probe.ts: TS2322");
  });

  test("two apps with different settings in one program reject date builders without `as`", () => {
    const diagnostics = diagnosticsFor(
      [{ name: "admin", defaultDateRepresentation: "temporal" }, { name: "user" }],
      bareDateTimeProbe,
    );
    const resolverErrors = diagnostics.filter((d) => d.startsWith("passthrough.ts: TS2554"));
    expect(resolverErrors).toHaveLength(2);
    expect(resolverErrors[0]).toContain("Expected 2 arguments, but got 0");
    expect(diagnostics.filter((d) => d.startsWith("probe.ts: TS2554"))).toHaveLength(2);
  });

  test("an explicit `as` still compiles when the included apps disagree", () => {
    const diagnostics = diagnosticsFor(
      [{ name: "admin", defaultDateRepresentation: "temporal" }, { name: "user" }],
      explicitAsProbe,
    );
    expect(diagnostics.filter((d) => d.startsWith("probe.ts:"))).toEqual([]);
  });
});
