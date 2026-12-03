import { describe, expect, test } from "vitest";
import { builtSdkDiagnostics } from "#/cli/shared/test-helpers/consumer-project";

type App = { name: string; defaultDecimalRepresentation?: "decimal" };

function registryFile(app: App): string {
  return `declare module "@tailor-platform/sdk" {\n  interface DecimalRepresentationRegistry {\n    ${JSON.stringify(app.name)}: ${JSON.stringify(app.defaultDecimalRepresentation ?? "unset")};\n  }\n}\n\nexport {};\n`;
}

function diagnosticsFor(apps: App[], probe: string): string[] {
  return builtSdkDiagnostics({
    ...Object.fromEntries(
      apps.map((app, index) => [`apps/${index}-${app.name}/tailor.d.ts`, registryFile(app)]),
    ),
    "probe.ts": probe,
  });
}

const decimalProbe = `
import { t, type output } from "@tailor-platform/sdk";
import type { Decimal } from "@tailor-platform/sdk/runtime";
const field = t.decimal();
declare const price: output<typeof field>;
export const asDecimal: Decimal = price;
`;

const stringProbe = `
import { t, type output } from "@tailor-platform/sdk";
const field = t.decimal();
declare const price: output<typeof field>;
export const asString: string = price;
`;

const optOutProbe = `
import { t, type output } from "@tailor-platform/sdk";
const field = t.decimal({ as: "string" });
declare const price: output<typeof field>;
export const asString: string = price;
`;

const explicitAsProbe = `
import { t } from "@tailor-platform/sdk";
export const price = t.decimal({ as: "decimal" });
export const label = t.decimal({ as: "string", optional: true });
`;

const bareProbe = `
import { t } from "@tailor-platform/sdk";
export const price = t.decimal();
`;

// Each case compiles the SDK entry through the TypeScript API, which takes seconds under load.
describe(
  "DecimalRepresentationRegistry through the public package entry",
  { timeout: 60_000 },
  () => {
    test("one app set to decimal types t.decimal() as Decimal", () => {
      expect(
        diagnosticsFor([{ name: "shop", defaultDecimalRepresentation: "decimal" }], decimalProbe),
      ).toEqual([]);
    });

    test('as: "string" keeps a field a string under the decimal default', () => {
      expect(
        diagnosticsFor([{ name: "shop", defaultDecimalRepresentation: "decimal" }], optOutProbe),
      ).toEqual([]);
    });

    test("one unset app keeps t.decimal() as a string", () => {
      expect(diagnosticsFor([{ name: "shop" }], stringProbe)).toEqual([]);
      expect(diagnosticsFor([{ name: "shop" }], decimalProbe)).not.toEqual([]);
    });

    test("apps that disagree reject t.decimal() without as, and accept an explicit as", () => {
      const apps: App[] = [
        { name: "shop", defaultDecimalRepresentation: "decimal" },
        { name: "billing" },
      ];

      expect(diagnosticsFor(apps, bareProbe).join("\n")).toContain("TS2554");
      expect(diagnosticsFor(apps, explicitAsProbe)).toEqual([]);
    });
  },
);
