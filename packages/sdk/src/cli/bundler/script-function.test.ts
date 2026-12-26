import { writeFileSync } from "node:fs";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import { join } from "pathe";
import { aroundAll, describe, expect, test } from "vitest";
import { findUndefinedReferences } from "./free-variables";
import {
  buildMinimalEntryFromResolved,
  collectSourceBindings,
  resolveNeededBindings,
  type SourceBinding,
} from "./script-function";

/**
 * Extract free variables from a function source for testing.
 * @param fnSource - The function source code.
 * @returns Set of free variable names.
 */
const extractFreeVariables = (fnSource: string) =>
  findUndefinedReferences(`const __fn = ${fnSource};`);

const bindingsMap = (
  entries: Array<[name: string, sourceText: string, kind: SourceBinding["kind"]]>,
) =>
  new Map<string, SourceBinding>(
    entries.map(([name, sourceText, kind]) => [name, { name, sourceText, kind }]),
  );

describe("collectSourceBindings", () => {
  let dir: string;
  let fileCounter = 0;

  aroundAll(async (runSuite) => {
    using tmp = tempDir("test-bindings-");
    dir = tmp.dir;
    await runSuite();
  });

  const collectFromSource = (content: string) => {
    const filePath = join(dir, `source-${fileCounter++}.ts`);
    writeFileSync(filePath, content);
    return collectSourceBindings(filePath);
  };

  test("collects import specifiers", () => {
    const bindings = collectFromSource(
      `import { formatAddress, MAX_LENGTH } from "./helpers";\nimport defaultExport from "./mod";\n`,
    );

    expect(bindings.get("formatAddress")?.kind).toBe("import");
    expect(bindings.get("MAX_LENGTH")?.kind).toBe("import");
    expect(bindings.get("defaultExport")?.kind).toBe("import");
  });

  test("collects namespace imports", () => {
    const bindings = collectFromSource(`import * as utils from "./utils";\n`);

    expect(bindings.get("utils")?.kind).toBe("import");
  });

  test("collects top-level variable declarations", () => {
    const bindings = collectFromSource(
      `const MAX_LENGTH = 100;\nconst PREFIX = "ADDR";\nlet counter = 0;\n`,
    );

    expect(bindings.get("MAX_LENGTH")?.kind).toBe("declaration");
    expect(bindings.has("PREFIX")).toBe(true);
    expect(bindings.has("counter")).toBe(true);
  });

  test("collects top-level function declarations", () => {
    const bindings = collectFromSource(`function compute(x) { return x * 2; }\n`);

    expect(bindings.get("compute")?.kind).toBe("declaration");
  });

  test("collects exported declarations", () => {
    const bindings = collectFromSource(
      `export const TAX_RATE = 0.1;\nexport function calcTotal(price) { return price * (1 + TAX_RATE); }\n`,
    );

    expect(bindings.get("TAX_RATE")?.kind).toBe("declaration");
    expect(bindings.get("calcTotal")?.kind).toBe("declaration");
  });

  test("does not include builder chain as free variable binding", () => {
    const bindings = collectFromSource(
      [
        `import { db } from "@tailor-platform/sdk";`,
        `import { formatAddress } from "./helpers";`,
        `const MAX = 100;`,
        `export const customer = db.table("Customer", {`,
        `  name: db.string(),`,
        `}).hooks({ fullAddress: { create: ({ data }) => formatAddress(data) } });`,
        ``,
      ].join("\n"),
    );

    expect(bindings.get("db")?.kind).toBe("import");
    expect(bindings.get("formatAddress")?.kind).toBe("import");
    expect(bindings.has("MAX")).toBe(true);
    expect(bindings.has("customer")).toBe(true);
  });
});

describe("resolveNeededBindings", () => {
  test("resolves import bindings for free variables", () => {
    const sourceBindings = bindingsMap([
      ["formatAddress", `import { formatAddress } from "./helpers";`, "import"],
      ["db", `import { db } from "@tailor-platform/sdk";`, "import"],
    ]);

    const freeVars = extractFreeVariables(`({ data }) => formatAddress(data)`);
    const result = resolveNeededBindings(freeVars, sourceBindings);

    expect(result.imports).toHaveLength(1);
    expect(result.imports[0]).toContain("formatAddress");
    expect(result.imports[0]).not.toContain("@tailor-platform/sdk");
    expect(result.declarations).toHaveLength(0);
  });

  test("resolves declaration bindings for free variables", () => {
    const sourceBindings = bindingsMap([["MAX_LENGTH", `const MAX_LENGTH = 100;`, "declaration"]]);

    const freeVars = extractFreeVariables(`({ value }) => value.length < MAX_LENGTH`);
    const result = resolveNeededBindings(freeVars, sourceBindings);

    expect(result.imports).toHaveLength(0);
    expect(result.declarations).toHaveLength(1);
    expect(result.declarations[0]).toBe("const MAX_LENGTH = 100;");
  });

  test("recursively resolves declaration dependencies", () => {
    const sourceBindings = bindingsMap([
      ["config", `const config = { max: 100 };`, "declaration"],
      ["MAX_LENGTH", `const MAX_LENGTH = config.max;`, "declaration"],
    ]);

    const freeVars = extractFreeVariables(`({ value }) => value.length < MAX_LENGTH`);
    const result = resolveNeededBindings(freeVars, sourceBindings);

    expect(result.declarations).toHaveLength(2);
    expect(result.declarations[0]).toBe("const config = { max: 100 };");
    expect(result.declarations[1]).toBe("const MAX_LENGTH = config.max;");
  });

  test("recursively resolves dependencies through TypeScript-typed declarations", () => {
    const addPrefixSource = `function addPrefix(value: string | null): string { return value ? \`\${LOCAL_PREFIX}\${value}\` : LOCAL_PREFIX + "unknown"; }`;
    const sourceBindings = bindingsMap([
      ["LOCAL_PREFIX", `const LOCAL_PREFIX = "item-";`, "declaration"],
      ["addPrefix", addPrefixSource, "declaration"],
    ]);

    const freeVars = extractFreeVariables(`({ value }) => addPrefix(value)`);
    const result = resolveNeededBindings(freeVars, sourceBindings);

    expect(result.declarations).toHaveLength(2);
    expect(result.declarations[0]).toBe(`const LOCAL_PREFIX = "item-";`);
    expect(result.declarations[1]).toBe(addPrefixSource);
    expect(result.unresolved).toHaveLength(0);
  });

  test("resolves mixed imports and declarations", () => {
    const sourceBindings = bindingsMap([
      ["format", `import { format } from "./format-utils";`, "import"],
      ["PREFIX", `const PREFIX = "ADDR";`, "declaration"],
      [
        "formatAddress",
        `function formatAddress(data) { return PREFIX + ": " + format(data); }`,
        "declaration",
      ],
    ]);

    const freeVars = extractFreeVariables(`({ data }) => formatAddress(data)`);
    const result = resolveNeededBindings(freeVars, sourceBindings);

    // Should include: formatAddress (direct), PREFIX (via formatAddress), format import (via formatAddress)
    expect(result.imports).toHaveLength(1);
    expect(result.imports[0]).toContain("format");
    expect(result.declarations[0]).toBe(`const PREFIX = "ADDR";`);
    expect(result.declarations[1]).toBe(
      `function formatAddress(data) { return PREFIX + ": " + format(data); }`,
    );
  });

  test.each([
    ["a parameter", "const isLarge = (limit: number) => limit > 5;"],
    ["a local variable", "function isLarge() { const limit = 5; return limit > 5; }"],
    ["a type", "const isLarge = (value: limit) => value > 5;"],
    ["a property", "const isLarge = (value: Order) => value.limit > 5;"],
  ])("leaves out a declaration that shares its name with only %s", (_, sourceText) => {
    const sourceBindings = bindingsMap([
      ["isLarge", sourceText, "declaration"],
      ["limit", "const limit = isLarge(10);", "declaration"],
    ]);

    const result = resolveNeededBindings(new Set(["isLarge"]), sourceBindings);

    expect(result.declarations).toEqual([sourceText]);
  });

  test.each([
    [
      "beside a parameter of that name",
      "const isLarge = (value: number, max = limit) => ((limit) => value > max)(1);",
    ],
    [
      "behind a typeof check",
      'const isLarge = (value: number) => typeof limit === "number" && value > limit;',
    ],
  ])("resolves a declaration that another one reads %s", (_, sourceText) => {
    const sourceBindings = bindingsMap([
      ["limit", "const limit = 5;", "declaration"],
      ["isLarge", sourceText, "declaration"],
    ]);

    const result = resolveNeededBindings(new Set(["isLarge"]), sourceBindings);

    expect(result.declarations).toEqual(["const limit = 5;", sourceText]);
  });

  test("gives the imports and the declarations in the order of the file", () => {
    const sourceBindings = bindingsMap([
      ["format", `import { format } from "./format";`, "import"],
      ["parse", `import { parse } from "./parse";`, "import"],
      ["isLarge", "const isLarge = (value) => parse(value) > limit;", "declaration"],
      ["limit", "const limit = format(5);", "declaration"],
    ]);

    const result = resolveNeededBindings(new Set(["isLarge"]), sourceBindings);

    expect(result.imports).toEqual([
      `import { format } from "./format";`,
      `import { parse } from "./parse";`,
    ]);
    expect(result.declarations).toEqual([
      "const isLarge = (value) => parse(value) > limit;",
      "const limit = format(5);",
    ]);
  });

  test("returns empty when no free variables", () => {
    const freeVars = extractFreeVariables(`({ value }) => value > 5`);
    const result = resolveNeededBindings(freeVars, bindingsMap([]));

    expect(result.imports).toHaveLength(0);
    expect(result.declarations).toHaveLength(0);
    expect(result.unresolved).toHaveLength(0);
  });

  test("reports unresolved free variables", () => {
    const sourceBindings = bindingsMap([["MAX_LENGTH", `const MAX_LENGTH = 100;`, "declaration"]]);

    const freeVars = extractFreeVariables(
      `({ value }) => externalFn(value) && value.length < MAX_LENGTH`,
    );
    const result = resolveNeededBindings(freeVars, sourceBindings);

    expect(result.declarations).toHaveLength(1);
    expect(result.unresolved).toEqual(["externalFn"]);
  });
});

describe("buildMinimalEntryFromResolved", () => {
  test("includes declarations in entry", () => {
    const entry = buildMinimalEntryFromResolved(
      [],
      [`const MAX_LENGTH = 100;`],
      `({ value }) => value.length < MAX_LENGTH`,
    );

    expect(entry).toContain("const MAX_LENGTH = 100;");
    expect(entry).toContain("export { __tailorMain as main };");
  });

  test("builds entry with no imports or declarations", () => {
    const entry = buildMinimalEntryFromResolved([], [], `({ value }) => value > 5`);

    expect(entry).toBe(
      "function __tailorMain(__tailorInput) { return (({ value }) => value > 5)(__tailorInput); }\nexport { __tailorMain as main };",
    );
  });

  test("passes every argument on to a function that takes several", () => {
    const fnSource = "(value, issues) => issues(value)";

    expect(buildMinimalEntryFromResolved([], [], fnSource, true)).toBe(
      `function __tailorMain(...__tailorArgs) { return (${fnSource})(...__tailorArgs); }\nexport { __tailorMain as main };`,
    );
  });
});
