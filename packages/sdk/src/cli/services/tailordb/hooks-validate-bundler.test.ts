import { existsSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "pathe";
import { aroundAll, aroundEach, describe, expect, test, vi } from "vitest";
import { findUndefinedReferences } from "#/cli/shared/free-variables";
import { db } from "#/configure/services/tailordb/schema";
import { getPrecompiledScriptExpr } from "#/parser/service/tailordb/hooks-validate-precompiled-expr";
import {
  collectSourceBindings,
  resolveNeededBindings,
  buildMinimalEntryFromResolved,
  precompileTailorDBTypeScripts,
  type SourceBinding,
} from "./hooks-validate-bundler";
import type { UpdateHookFn } from "#/configure/services/tailordb/types";
import type { TailorDBTypeRaw } from "#/types/tailordb.generated";
import type * as rolldown from "rolldown";

let expectVirtualEntry = false;

type RolldownModule = typeof rolldown;
type ValueArgs = { value: string };
type NowArgs = { now: string };
type InputArgs = { input: Record<string, unknown> };

vi.mock("rolldown", async (importOriginal) => {
  const original = await importOriginal<RolldownModule>();
  return {
    ...original,
    build: async (...args: Parameters<RolldownModule["build"]>) => {
      if (!expectVirtualEntry) {
        return original.build(...args);
      }

      const options = args[0] as unknown as rolldown.BuildOptions;
      const input = options.input;
      if (typeof input !== "string" || existsSync(input)) {
        throw new Error(`Expected a virtual TailorDB script entry, received ${String(input)}`);
      }
      const plugins = options.plugins as rolldown.Plugin[];
      if (!plugins.some((plugin) => plugin.name === "tailor-virtual-entry")) {
        throw new Error("Virtual entry plugin was not configured");
      }

      return {
        output: [{ code: "module.exports.main = input => input.value;" }],
      } as unknown as Awaited<ReturnType<RolldownModule["build"]>>;
    },
  };
});

aroundEach(async (runTest) => {
  await runTest();
  expectVirtualEntry = false;
});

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

describe("precompileTailorDBTypeScripts", () => {
  test("names the table of an async validator, leaving its file to the loader", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "tailordb-script-async-validate-"));
    const sourceFile = join(tempDir, "type.ts");
    writeFileSync(sourceFile, "");
    const type = {
      name: "Order",
      fields: {},
      metadata: { typeValidate: async () => [] },
    } as unknown as TailorDBTypeRaw;

    try {
      await expect(
        precompileTailorDBTypeScripts(type, sourceFile, undefined),
      ).rejects.toMatchObject({
        code: "TAILORDB_VALIDATOR_ASYNC_UNSUPPORTED",
        message: 'typeValidate in table "Order" must be synchronous.',
        suggestion: "Remove the async keyword.",
        context: { tableName: "Order", kind: "typeValidate" },
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("names the variables a hook captures that its file does not define", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "tailordb-script-unresolved-"));
    const sourceFile = join(tempDir, "type.ts");
    writeFileSync(sourceFile, "");
    const type = {
      name: "Order",
      fields: {},
      // @ts-expect-error missingHelper is deliberately undeclared
      metadata: { typeValidate: () => missingHelper() },
    } as unknown as TailorDBTypeRaw;

    try {
      await expect(
        precompileTailorDBTypeScripts(type, sourceFile, undefined),
      ).rejects.toMatchObject({
        code: "TAILORDB_HOOK_UNRESOLVED_REFERENCE",
        message: 'typeValidate in table "Order" captures unresolvable variables (missingHelper).',
        context: { tableName: "Order", kind: "typeValidate", names: ["missingHelper"] },
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("bundles captured declarations with TypeScript syntax", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "tailordb-script-typescript-entry-"));
    const sourceFile = join(tempDir, "type.ts");
    writeFileSync(sourceFile, 'const prefix: string = "PREFIX";\n');
    const prefix = "unused";
    const createHook = ({ value }: ValueArgs) => prefix + value;
    const type = {
      name: "SharedType",
      fields: {
        value: {
          type: "string",
          metadata: { hooks: { create: createHook } },
        },
      },
      metadata: {},
    } as unknown as TailorDBTypeRaw;

    try {
      await precompileTailorDBTypeScripts(type, sourceFile, undefined);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }

    expect(getPrecompiledScriptExpr(createHook, "hooks.create")).toBeDefined();
  });

  test("keeps per-role expressions when one function serves multiple roles", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "tailordb-script-shared-fn-"));
    const sourceFile = join(tempDir, "type.ts");
    writeFileSync(sourceFile, "");
    const sharedHook = ({ now }: NowArgs) => now;
    const type = {
      name: "SharedType",
      fields: {
        touchedAt: {
          type: "datetime",
          metadata: { hooks: { create: sharedHook, update: sharedHook } },
        },
      },
      metadata: {},
    } as unknown as TailorDBTypeRaw;

    try {
      await precompileTailorDBTypeScripts(type, sourceFile, undefined);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }

    expect(getPrecompiledScriptExpr(sharedHook, "hooks.create")).not.toContain("_oldValue");
    expect(getPrecompiledScriptExpr(sharedHook, "hooks.update")).toContain("_oldValue");
  });

  test("keeps per-operation expressions when one function serves both type hooks", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "tailordb-script-shared-type-hook-"));
    const sourceFile = join(tempDir, "type.ts");
    writeFileSync(sourceFile, "");
    const sharedTypeHook = ({ input }: InputArgs) => input;
    const type = {
      name: "SharedType",
      fields: {},
      metadata: { typeHook: { create: sharedTypeHook, update: sharedTypeHook } },
    } as unknown as TailorDBTypeRaw;

    try {
      await precompileTailorDBTypeScripts(type, sourceFile, undefined);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }

    expect(getPrecompiledScriptExpr(sharedTypeHook, "typeHook.create")).toBeDefined();
    expect(getPrecompiledScriptExpr(sharedTypeHook, "typeHook.update")).toBeDefined();
  });

  test("ignores a user-owned precompiled-expression property", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "tailordb-script-user-property-"));
    const sourceFile = join(tempDir, "type.ts");
    writeFileSync(sourceFile, "");
    const sharedHook = Object.assign(({ now }: NowArgs) => now, {
      __precompiledScriptExpr: { "hooks.create": "USER_VALUE" },
    });
    const inheritedPin = {
      [Symbol.for("tailor-platform/sdk:precompiled-script-expr")]: {
        "hooks.create": "INHERITED_VALUE",
      },
    };
    Object.setPrototypeOf(inheritedPin, Object.getPrototypeOf(sharedHook));
    Object.setPrototypeOf(sharedHook, inheritedPin);
    expect(getPrecompiledScriptExpr(sharedHook, "hooks.create")).toBeUndefined();
    const type = {
      name: "SharedType",
      fields: {
        touchedAt: {
          type: "datetime",
          metadata: { hooks: { create: sharedHook, update: sharedHook } },
        },
      },
      metadata: {},
    } as unknown as TailorDBTypeRaw;

    try {
      await precompileTailorDBTypeScripts(type, sourceFile, undefined);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }

    expect(getPrecompiledScriptExpr(sharedHook, "hooks.create")).not.toBe("USER_VALUE");
    expect(getPrecompiledScriptExpr(sharedHook, "hooks.create")).not.toContain("_oldValue");
    expect(getPrecompiledScriptExpr(sharedHook, "hooks.update")).toContain("_oldValue");
  });

  test("applies a pinned built-in expression only to its role", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "tailordb-script-pinned-role-"));
    const sourceFile = join(tempDir, "type.ts");
    writeFileSync(sourceFile, "");
    const pinnedHook = db.fields.timestamps().updatedAt.metadata.hooks?.update as
      | UpdateHookFn<string | Date | null | undefined, string | Date>
      | undefined;
    expect(pinnedHook).toBeDefined();
    const pinnedUpdateExpr = getPrecompiledScriptExpr(pinnedHook!, "hooks.update");
    expect(pinnedUpdateExpr).toContain("_oldValue");
    const type = {
      name: "SharedType",
      fields: {
        touchedAt: {
          type: "datetime",
          metadata: { hooks: { create: pinnedHook, update: pinnedHook } },
        },
      },
      metadata: {},
    } as unknown as TailorDBTypeRaw;

    try {
      await precompileTailorDBTypeScripts(type, sourceFile, undefined);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }

    expect(getPrecompiledScriptExpr(pinnedHook!, "hooks.create")).not.toContain("_oldValue");
    expect(getPrecompiledScriptExpr(pinnedHook!, "hooks.update")).toBe(pinnedUpdateExpr);
  });

  test("uses an in-memory entry for scripts with source dependencies", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "tailordb-script-entry-"));
    const sourceFile = join(tempDir, "type.ts");
    writeFileSync(sourceFile, 'const prefix = "PREFIX";\n');
    const prefix = "unused";
    const createHook = ({ value }: ValueArgs) => prefix + value;
    const type = {
      name: "SharedType",
      fields: {
        value: {
          type: "string",
          metadata: { hooks: { create: createHook } },
        },
      },
      metadata: {},
    } as unknown as TailorDBTypeRaw;

    expectVirtualEntry = true;
    try {
      await precompileTailorDBTypeScripts(type, sourceFile, undefined);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }

    expect(getPrecompiledScriptExpr(createHook, "hooks.create")).toContain("module.exports.main");
  });

  test("bundles a source constant that the script reads behind a typeof ternary guard", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "tailordb-script-typeof-guard-"));
    const sourceFile = join(tempDir, "type.ts");
    writeFileSync(sourceFile, 'const DEFAULT_VALUE = "configured";\n');
    const DEFAULT_VALUE = "unused";
    const createHook = () => (typeof DEFAULT_VALUE !== "undefined" ? DEFAULT_VALUE : "fallback");
    const type = {
      name: "SharedType",
      fields: {
        value: {
          type: "string",
          metadata: { hooks: { create: createHook } },
        },
      },
      metadata: {},
    } as unknown as TailorDBTypeRaw;

    try {
      await precompileTailorDBTypeScripts(type, sourceFile, undefined);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }

    expect(getPrecompiledScriptExpr(createHook, "hooks.create")).toContain("configured");
  });

  test("inlines a script that only reads an absent global behind a typeof guard", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "tailordb-script-typeof-global-"));
    const sourceFile = join(tempDir, "type.ts");
    writeFileSync(sourceFile, "");
    const createHook = () => (typeof window !== "undefined" ? window.location.href : "server");
    const type = {
      name: "SharedType",
      fields: {
        value: {
          type: "string",
          metadata: { hooks: { create: createHook } },
        },
      },
      metadata: {},
    } as unknown as TailorDBTypeRaw;

    try {
      await precompileTailorDBTypeScripts(type, sourceFile, undefined);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }

    expect(getPrecompiledScriptExpr(createHook, "hooks.create")).not.toContain("module.exports");
  });
});

describe("collectSourceBindings", () => {
  let tempDir: string;
  let fileCounter = 0;

  aroundAll(async (runSuite) => {
    tempDir = mkdtempSync(join(tmpdir(), "test-bindings-"));
    await runSuite();
    rmSync(tempDir, { recursive: true, force: true });
  });

  const collectFromSource = (content: string) => {
    const filePath = join(tempDir, `source-${fileCounter++}.ts`);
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
    // Dependencies must appear before dependents (topological order)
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
    // Dependencies must appear before dependents (topological order)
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
    // Dependencies must appear before dependents (topological order)
    expect(result.declarations[0]).toBe(`const PREFIX = "ADDR";`);
    expect(result.declarations[1]).toBe(
      `function formatAddress(data) { return PREFIX + ": " + format(data); }`,
    );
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
  test("resolves relative import paths to absolute", () => {
    const entry = buildMinimalEntryFromResolved(
      [`import { formatAddress } from "./helpers";`],
      [],
      `({ data }) => formatAddress(data)`,
      "/project/src/customer.ts",
    );

    expect(entry).toContain("formatAddress");
    expect(entry).toContain("/project/src/helpers");
    expect(entry).toContain("export function main(input)");
  });

  test("includes declarations in entry", () => {
    const entry = buildMinimalEntryFromResolved(
      [],
      [`const MAX_LENGTH = 100;`],
      `({ value }) => value.length < MAX_LENGTH`,
      "/project/src/customer.ts",
    );

    expect(entry).toContain("const MAX_LENGTH = 100;");
    expect(entry).toContain("export function main(input)");
  });

  test("builds entry with no imports or declarations", () => {
    const entry = buildMinimalEntryFromResolved(
      [],
      [],
      `({ value }) => value > 5`,
      "/project/src/customer.ts",
    );

    expect(entry).toBe(`export function main(input) { return (({ value }) => value > 5)(input); }`);
  });

  test("does not rewrite non-relative import paths", () => {
    const entry = buildMinimalEntryFromResolved(
      [`import { db } from "@tailor-platform/sdk";`],
      [],
      `({ data }) => data`,
      "/project/src/customer.ts",
    );

    expect(entry).toContain(`from "@tailor-platform/sdk"`);
  });
});

describe("precompileTailorDBTypeScripts date default", () => {
  test("folds the configured date default into hook expressions", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "tailordb-script-date-default-"));
    const sourceFile = join(tempDir, "type.ts");
    writeFileSync(
      sourceFile,
      "const mode = globalThis.process?.env.__TAILOR_PLATFORM_BUNDLE_DATE_DEFAULT;\n",
    );
    const mode = "unused";
    const createHook = ({ value }: ValueArgs) => value + mode;
    const type = {
      name: "DatedType",
      fields: { value: { type: "string", metadata: { hooks: { create: createHook } } } },
      metadata: {},
    } as unknown as TailorDBTypeRaw;

    try {
      await precompileTailorDBTypeScripts(type, sourceFile, undefined, "temporal");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }

    expect(getPrecompiledScriptExpr(createHook, "hooks.create", "temporal")).toMatch(
      /["'`]temporal["'`]/,
    );
  });

  test("keeps one expression per date default when applications share a hook", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "tailordb-script-date-default-shared-"));
    const sourceFile = join(tempDir, "type.ts");
    writeFileSync(
      sourceFile,
      "const mode = globalThis.process?.env.__TAILOR_PLATFORM_BUNDLE_DATE_DEFAULT;\n",
    );
    const mode = "unused";
    const createHook = ({ value }: ValueArgs) => value + mode;
    const type = {
      name: "SharedType",
      fields: { value: { type: "string", metadata: { hooks: { create: createHook } } } },
      metadata: {},
    } as unknown as TailorDBTypeRaw;

    try {
      await precompileTailorDBTypeScripts(type, sourceFile, undefined, "legacy");
      await precompileTailorDBTypeScripts(type, sourceFile, undefined, "temporal");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }

    expect(getPrecompiledScriptExpr(createHook, "hooks.create", "legacy")).not.toMatch(
      /["'`]temporal["'`]/,
    );
    expect(getPrecompiledScriptExpr(createHook, "hooks.create", "temporal")).toMatch(
      /["'`]temporal["'`]/,
    );
  });
});
