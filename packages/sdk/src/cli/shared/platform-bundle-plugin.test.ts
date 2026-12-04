import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TraceMap } from "@jridgewell/trace-mapping";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import { build } from "rolldown";
import { describe, expect, test } from "vitest";
import { originalPositionAt } from "#/cli/shared/test-helpers/sourcemap";
import { assertDefined } from "#/utils/assert";
import {
  createPlatformBundleDefinePlugin,
  platformBundleDefinePlugin,
  type PlatformBundleDefaults,
} from "./platform-bundle-plugin";

const legacyDefaults: PlatformBundleDefaults = {
  dateDefault: "legacy",
  decimalDefault: "legacy",
  kyselyTemporal: false,
  kyselyDecimal: false,
};

const run = (code: string, plugin = platformBundleDefinePlugin): string | null => {
  const transform = plugin.transform as (code: string) => { code: string } | null;
  return transform(code)?.code ?? null;
};

describe("platformBundleDefinePlugin", () => {
  test.each([
    "process.env.__TAILOR_PLATFORM_BUNDLE",
    "globalThis.process?.env.__TAILOR_PLATFORM_BUNDLE_WITHOUT_DATE",
    "globalThis.process?.env.__TAILOR_PLATFORM_BUNDLE_WITHOUT_TEMPORAL",
    "globalThis.process?.env.__TAILOR_PLATFORM_BUNDLE_DATE_DEFAULT",
    "globalThis.process?.env.__TAILOR_PLATFORM_BUNDLE_DECIMAL_DEFAULT",
    "globalThis.process?.env.__TAILOR_PLATFORM_BUNDLE_KYSELY_TEMPORAL",
    "globalThis.process?.env.__TAILOR_PLATFORM_BUNDLE_KYSELY_DECIMAL",
  ])("preserves error positions after folding %s", async (gate) => {
    using tmp = tempDir("platform-sourcemap-");
    const sourceLines = [
      `export function main() { if (${gate}) throw new Error("GATE"); }`,
      `export function later() { throw new Error("LATER"); }`,
    ];
    const sourceFile = join(tmp.dir, "function.js");
    writeFileSync(sourceFile, sourceLines.join("\n"));
    const result = await build({
      input: sourceFile,
      plugins: [
        createPlatformBundleDefinePlugin(
          { date: false, temporal: false, decimal: false },
          {
            ...legacyDefaults,
            dateDefault: "date",
            decimalDefault: "decimal",
            kyselyTemporal: true,
            kyselyDecimal: true,
          },
        ),
      ],
      output: { format: "esm", sourcemap: true, minify: true },
      write: false,
    });
    const chunk = result.output[0];
    expect(chunk.type).toBe("chunk");
    const traceMap = new TraceMap(assertDefined(chunk.map, "sourcemap missing").toString());
    for (const [index, message] of ["GATE", "LATER"].entries()) {
      const messageOffset = chunk.code.indexOf(message);
      expect(messageOffset).toBeGreaterThan(-1);
      expect(
        originalPositionAt(traceMap, chunk.code, chunk.code.lastIndexOf("throw", messageOffset)),
      ).toMatchObject({
        line: index + 1,
        column: assertDefined(sourceLines[index], "source line missing").indexOf("throw"),
      });
    }
  });

  test("folds the gate member-expression to true", () => {
    expect(run("if (!process.env.__TAILOR_PLATFORM_BUNDLE) register();")).toBe(
      "if (!true) register();",
    );
  });

  test("skips source without the token", () => {
    expect(run("export const x = 1;")).toBeNull();
  });

  test("does not rewrite a longer key or a different owner", () => {
    const longerKey = "read(process.env.__TAILOR_PLATFORM_BUNDLE_MODE);";
    expect(run(longerKey)).toBe(longerKey);
    const otherOwner = "read(self.process.env.__TAILOR_PLATFORM_BUNDLE);";
    expect(run(otherOwner)).toBe(otherOwner);
  });
});

describe("createPlatformBundleDefinePlugin", () => {
  const code =
    "read(globalThis.process?.env.__TAILOR_PLATFORM_BUNDLE_WITHOUT_DATE, globalThis.process?.env.__TAILOR_PLATFORM_BUNDLE_WITHOUT_TEMPORAL, globalThis.process?.env.__TAILOR_PLATFORM_BUNDLE_WITHOUT_DECIMAL);";

  test("keeps both date representations and leaves decimal out by default", () => {
    expect(run(code)).toBe("read(false, false, true);");
  });

  test("folds the decimal gate to false only when the bundle keeps decimal", () => {
    expect(
      run(
        code,
        createPlatformBundleDefinePlugin(
          { date: true, temporal: true, decimal: true },
          legacyDefaults,
        ),
      ),
    ).toBe("read(false, false, false);");
  });

  test("folds the gates of representations the bundle leaves out to true", () => {
    expect(
      run(
        code,
        createPlatformBundleDefinePlugin(
          { date: false, temporal: true, decimal: false },
          legacyDefaults,
        ),
      ),
    ).toBe("read(true, false, true);");
    expect(
      run(
        code,
        createPlatformBundleDefinePlugin(
          { date: true, temporal: false, decimal: false },
          legacyDefaults,
        ),
      ),
    ).toBe("read(false, true, true);");
  });
});

describe("createPlatformBundleDefinePlugin date default", () => {
  const code = "read(globalThis.process?.env.__TAILOR_PLATFORM_BUNDLE_DATE_DEFAULT);";

  test("folds the date default gate to undefined when the bundle keeps the legacy default", () => {
    expect(run(code)).toBe("read(undefined);");
    expect(
      run(
        code,
        createPlatformBundleDefinePlugin(
          { date: true, temporal: true, decimal: false },
          { ...legacyDefaults, dateDefault: "legacy" },
        ),
      ),
    ).toBe("read(undefined);");
  });

  test("folds the date default gate to the configured representation literal", () => {
    expect(
      run(
        code,
        createPlatformBundleDefinePlugin(
          { date: true, temporal: true, decimal: false },
          { ...legacyDefaults, dateDefault: "temporal" },
        ),
      ),
    ).toBe('read("temporal");');
    expect(
      run(
        code,
        createPlatformBundleDefinePlugin(
          { date: true, temporal: true, decimal: false },
          { ...legacyDefaults, dateDefault: "date" },
        ),
      ),
    ).toBe('read("date");');
  });

  test("the bare gate fold does not eat the date default gate", () => {
    const both =
      "a(process.env.__TAILOR_PLATFORM_BUNDLE, globalThis.process?.env.__TAILOR_PLATFORM_BUNDLE_DATE_DEFAULT);";
    expect(run(both)).toBe("a(true, undefined);");
  });
});

describe("createPlatformBundleDefinePlugin decimal default", () => {
  const code = "read(globalThis.process?.env.__TAILOR_PLATFORM_BUNDLE_DECIMAL_DEFAULT);";

  test("folds the decimal default gate to undefined unless a decimal default is configured", () => {
    expect(run(code)).toBe("read(undefined);");
    expect(
      run(
        code,
        createPlatformBundleDefinePlugin(undefined, {
          ...legacyDefaults,
          decimalDefault: "legacy",
        }),
      ),
    ).toBe("read(undefined);");
  });

  test("folds the decimal default gate to the configured representation literal", () => {
    expect(
      run(
        code,
        createPlatformBundleDefinePlugin(undefined, {
          ...legacyDefaults,
          decimalDefault: "decimal",
        }),
      ),
    ).toBe('read("decimal");');
  });

  test("keeps the Decimal converter in a bundle that declares no representations when the default is decimal", () => {
    const withoutDecimal =
      "read(globalThis.process?.env.__TAILOR_PLATFORM_BUNDLE_WITHOUT_DECIMAL);";
    expect(run(withoutDecimal, createPlatformBundleDefinePlugin(undefined, legacyDefaults))).toBe(
      "read(true);",
    );
    expect(
      run(
        withoutDecimal,
        createPlatformBundleDefinePlugin(undefined, {
          ...legacyDefaults,
          decimalDefault: "decimal",
        }),
      ),
    ).toBe("read(false);");
  });
});

describe("createPlatformBundleDefinePlugin kysely decimal", () => {
  const code = "read(globalThis.process?.env.__TAILOR_PLATFORM_BUNDLE_KYSELY_DECIMAL);";

  test("folds the kysely decimal gate to undefined unless the plugin is configured with decimal", () => {
    expect(run(code)).toBe("read(undefined);");
    expect(
      run(
        code,
        createPlatformBundleDefinePlugin(undefined, {
          ...legacyDefaults,
          dateDefault: "legacy",
          kyselyTemporal: false,
          kyselyDecimal: false,
        }),
      ),
    ).toBe("read(undefined);");
  });

  test("folds the kysely decimal gate to the string true when the plugin is configured with decimal", () => {
    expect(
      run(
        code,
        createPlatformBundleDefinePlugin(undefined, {
          ...legacyDefaults,
          dateDefault: "legacy",
          kyselyTemporal: false,
          kyselyDecimal: true,
        }),
      ),
    ).toBe('read("true");');
  });
});

describe("createPlatformBundleDefinePlugin kysely temporal", () => {
  const code = "read(globalThis.process?.env.__TAILOR_PLATFORM_BUNDLE_KYSELY_TEMPORAL);";

  test("folds the kysely temporal gate to undefined unless the plugin is configured with temporal", () => {
    expect(run(code)).toBe("read(undefined);");
    expect(
      run(
        code,
        createPlatformBundleDefinePlugin(undefined, {
          ...legacyDefaults,
          dateDefault: "legacy",
          kyselyTemporal: false,
        }),
      ),
    ).toBe("read(undefined);");
  });

  test("folds the kysely temporal gate to the string true when the plugin is configured with temporal", () => {
    expect(
      run(
        code,
        createPlatformBundleDefinePlugin(undefined, {
          ...legacyDefaults,
          dateDefault: "legacy",
          kyselyTemporal: true,
        }),
      ),
    ).toBe('read("true");');
  });
});

describe("date default gate in the built runtime", () => {
  // The gate is read by the SDK's own runtime code, which user bundles pull in
  // from dist. If tsdown ever emitted it in a shape the regex does not match,
  // a deployed function would silently fall back to string values.
  test("the built chunk reads the gate in the exact shape the plugin folds", () => {
    const distDir = join(import.meta.dirname, "..", "..", "..", "dist");
    const chunk = readdirSync(distDir)
      .filter((name) => name.endsWith(".mjs"))
      .map((name) => readFileSync(join(distDir, name), "utf8"))
      .find((code) => code.includes("function bundledDateDefault"));
    expect(
      chunk,
      "run `pnpm build` first: dist has no chunk with bundledDateDefault",
    ).toBeDefined();

    const folded = run(
      chunk!,
      createPlatformBundleDefinePlugin(undefined, { ...legacyDefaults, dateDefault: "temporal" }),
    );
    expect(folded).not.toContain("__TAILOR_PLATFORM_BUNDLE_DATE_DEFAULT");
    expect(folded).toMatch(/="temporal";return \w+===`temporal`\|\|\w+===`date`\?\w+:`legacy`/);
  });
});

describe("decimal default gate in the built runtime", () => {
  // Same reason as the date default: a shape the regex misses would leave deployed functions
  // reading strings while `tailor.d.ts` says Decimal.
  test("the built chunk reads the gate in the exact shape the plugin folds", () => {
    const distDir = join(import.meta.dirname, "..", "..", "..", "dist");
    const chunk = readdirSync(distDir)
      .filter((name) => name.endsWith(".mjs"))
      .map((name) => readFileSync(join(distDir, name), "utf8"))
      .find((code) => code.includes("function bundledDecimalDefault"));
    expect(
      chunk,
      "run `pnpm build` first: dist has no chunk with bundledDecimalDefault",
    ).toBeDefined();

    const folded = run(
      chunk!,
      createPlatformBundleDefinePlugin(undefined, { ...legacyDefaults, decimalDefault: "decimal" }),
    );
    expect(folded).not.toContain("__TAILOR_PLATFORM_BUNDLE_DECIMAL_DEFAULT");
    expect(folded).toMatch(/="decimal";return \w+===`decimal`\?\w+:`legacy`/);
  });
});

describe("kysely temporal gate in the built runtime", () => {
  // `getDB` of `@tailor-platform/sdk/plugin/kysely-type/db` reads the gate from dist. If tsdown
  // ever emitted it in a shape the regex does not match, a deployed function would silently
  // read Date and string values while the project's types say Temporal.
  test("the built db module reads the gate in the exact shape the plugin folds", () => {
    const built = readFileSync(
      join(
        import.meta.dirname,
        "..",
        "..",
        "..",
        "dist",
        "plugin",
        "builtin",
        "kysely-type",
        "db.mjs",
      ),
      "utf8",
    );

    const folded = run(
      built,
      createPlatformBundleDefinePlugin(undefined, {
        ...legacyDefaults,
        dateDefault: "legacy",
        kyselyTemporal: true,
      }),
    );
    expect(folded).not.toContain("__TAILOR_PLATFORM_BUNDLE_KYSELY_TEMPORAL");
    expect(folded).toContain('"true"===`true`');
  });

  test("the built db module reads the decimal gate in the exact shape the plugin folds", () => {
    const built = readFileSync(
      join(
        import.meta.dirname,
        "..",
        "..",
        "..",
        "dist",
        "plugin",
        "builtin",
        "kysely-type",
        "db.mjs",
      ),
      "utf8",
    );

    const folded = run(
      built,
      createPlatformBundleDefinePlugin(undefined, {
        ...legacyDefaults,
        dateDefault: "legacy",
        kyselyTemporal: false,
        kyselyDecimal: true,
      }),
    );
    expect(folded).not.toContain("__TAILOR_PLATFORM_BUNDLE_KYSELY_DECIMAL");
    expect(folded).toContain('"true"===`true`');
  });
});
