import { existsSync, writeFileSync } from "node:fs";
import * as vm from "node:vm";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import { join } from "pathe";
import { aroundEach, describe, expect, test, vi } from "vitest";
import { collectWarnings } from "#/cli/errors/warnings";
import { db } from "#/configure/services/tailordb/schema";
import { getPrecompiledScriptExpr } from "#/parser/service/tailordb/hooks-validate-precompiled-expr";
import { assertDefined } from "#/utils/assert";
import { precompileTailorDBTypeScripts } from "./hooks-validate-bundler";
import type { UpdateHookFn } from "#/configure/services/tailordb/types";
import type { TailorDBTypeRaw } from "#/types/tailordb.generated";
import type * as rolldown from "rolldown";

let expectVirtualEntry = false;

type RolldownModule = typeof rolldown;
type ValueArgs = { value: string };
type NowArgs = { now: string };
type InputArgs = { input: Record<string, unknown> };

const DEFAULT_VALUE = "unused";
const input = { fallback: DEFAULT_VALUE };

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
        output: [
          { code: "module.exports.main = input => input.value;", imports: [], dynamicImports: [] },
        ],
      } as unknown as Awaited<ReturnType<RolldownModule["build"]>>;
    },
  };
});

aroundEach(async (runTest) => {
  await runTest();
  expectVirtualEntry = false;
});

describe("precompileTailorDBTypeScripts", () => {
  test("names the table of an async validator, leaving its file to the loader", async () => {
    using tmp = tempDir("tailordb-script-async-validate-");
    const dir = tmp.dir;
    const sourceFile = join(dir, "type.ts");
    writeFileSync(sourceFile, "");
    const type = {
      name: "Order",
      fields: {},
      metadata: { typeValidate: async () => [] },
    } as unknown as TailorDBTypeRaw;

    await expect(precompileTailorDBTypeScripts(type, sourceFile, undefined)).rejects.toMatchObject({
      code: "TAILORDB_VALIDATOR_ASYNC_UNSUPPORTED",
      message: 'typeValidate in table "Order" must be synchronous.',
      suggestion: "Remove the async keyword.",
      context: { tableName: "Order", kind: "typeValidate" },
    });
  });

  test("names the variables a hook captures that its file does not define", async () => {
    using tmp = tempDir("tailordb-script-unresolved-");
    const dir = tmp.dir;
    const sourceFile = join(dir, "type.ts");
    writeFileSync(sourceFile, "");
    const type = {
      name: "Order",
      fields: {},
      // @ts-expect-error missingHelper is deliberately undeclared
      metadata: { typeValidate: () => missingHelper() },
    } as unknown as TailorDBTypeRaw;

    await expect(precompileTailorDBTypeScripts(type, sourceFile, undefined)).rejects.toMatchObject({
      code: "TAILORDB_HOOK_UNRESOLVED_REFERENCE",
      message: 'typeValidate in table "Order" captures unresolvable variables (missingHelper).',
      context: { tableName: "Order", kind: "typeValidate", names: ["missingHelper"] },
    });
  });

  test("bundles captured declarations with TypeScript syntax", async () => {
    using tmp = tempDir("tailordb-script-typescript-entry-");
    const dir = tmp.dir;
    const sourceFile = join(dir, "type.ts");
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

    await precompileTailorDBTypeScripts(type, sourceFile, undefined);

    expect(getPrecompiledScriptExpr(createHook, "hooks.create")).toBeDefined();
  });

  test("keeps per-role expressions when one function serves multiple roles", async () => {
    using tmp = tempDir("tailordb-script-shared-fn-");
    const dir = tmp.dir;
    const sourceFile = join(dir, "type.ts");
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

    await precompileTailorDBTypeScripts(type, sourceFile, undefined);

    expect(getPrecompiledScriptExpr(sharedHook, "hooks.create")).not.toContain("_oldValue");
    expect(getPrecompiledScriptExpr(sharedHook, "hooks.update")).toContain("_oldValue");
  });

  test("keeps per-operation expressions when one function serves both type hooks", async () => {
    using tmp = tempDir("tailordb-script-shared-type-hook-");
    const dir = tmp.dir;
    const sourceFile = join(dir, "type.ts");
    writeFileSync(sourceFile, "");
    const sharedTypeHook = ({ input }: InputArgs) => input;
    const type = {
      name: "SharedType",
      fields: {},
      metadata: { typeHook: { create: sharedTypeHook, update: sharedTypeHook } },
    } as unknown as TailorDBTypeRaw;

    await precompileTailorDBTypeScripts(type, sourceFile, undefined);

    expect(getPrecompiledScriptExpr(sharedTypeHook, "typeHook.create")).toBeDefined();
    expect(getPrecompiledScriptExpr(sharedTypeHook, "typeHook.update")).toBeDefined();
  });

  test("ignores a user-owned precompiled-expression property", async () => {
    using tmp = tempDir("tailordb-script-user-property-");
    const dir = tmp.dir;
    const sourceFile = join(dir, "type.ts");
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

    await precompileTailorDBTypeScripts(type, sourceFile, undefined);

    expect(getPrecompiledScriptExpr(sharedHook, "hooks.create")).not.toBe("USER_VALUE");
    expect(getPrecompiledScriptExpr(sharedHook, "hooks.create")).not.toContain("_oldValue");
    expect(getPrecompiledScriptExpr(sharedHook, "hooks.update")).toContain("_oldValue");
  });

  test("applies a pinned built-in expression only to its role", async () => {
    using tmp = tempDir("tailordb-script-pinned-role-");
    const dir = tmp.dir;
    const sourceFile = join(dir, "type.ts");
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

    await precompileTailorDBTypeScripts(type, sourceFile, undefined);

    expect(getPrecompiledScriptExpr(pinnedHook!, "hooks.create")).not.toContain("_oldValue");
    expect(getPrecompiledScriptExpr(pinnedHook!, "hooks.update")).toBe(pinnedUpdateExpr);
  });

  test("uses an in-memory entry for scripts with source dependencies", async () => {
    using tmp = tempDir("tailordb-script-entry-");
    const dir = tmp.dir;
    const sourceFile = join(dir, "type.ts");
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
    await precompileTailorDBTypeScripts(type, sourceFile, undefined);

    expect(getPrecompiledScriptExpr(createHook, "hooks.create")).toContain("module.exports.main");
  });

  test.each([
    [
      "a destructuring default",
      ({ input }: InputArgs) => {
        const { limit = DEFAULT_VALUE } = input;
        return limit;
      },
    ],
    [
      "code after a block that declares the same name",
      () => {
        for (const DEFAULT_VALUE of [""]) void DEFAULT_VALUE;
        return DEFAULT_VALUE;
      },
    ],
    ["a name of the function's entry", () => input.fallback],
  ])("bundles a source constant that the script reads in %s", async (_, createHook) => {
    using tmp = tempDir("tailordb-script-outside-name-");
    const sourceFile = join(tmp.dir, "type.ts");
    writeFileSync(
      sourceFile,
      'const DEFAULT_VALUE = "configured";\nconst input = { fallback: DEFAULT_VALUE };\n',
    );
    const type = {
      name: "SharedType",
      fields: { value: { type: "string", metadata: { hooks: { create: createHook } } } },
      metadata: {},
    } as unknown as TailorDBTypeRaw;

    await precompileTailorDBTypeScripts(type, sourceFile, undefined);

    expect(getPrecompiledScriptExpr(createHook, "hooks.create")).toContain("configured");
  });

  interface TableMetadata {
    /** Metadata of the field `value` */
    value?: object;
    /** Metadata of the table */
    metadata?: object;
  }

  const loadTable = async (file: string, table: TableMetadata) => {
    using tmp = tempDir("tailordb-script-global-name-");
    const sourceFile = join(tmp.dir, "type.ts");
    writeFileSync(sourceFile, file);
    writeFileSync(
      join(tmp.dir, "event.ts"),
      'export const Event = { Paid: 7 };\nexport { Event as Temporal };\nexport const sizeOf = () => new Map([["limit", 5]]).size;\n',
    );
    const type = {
      name: "Order",
      fields: { value: { type: "string", metadata: table.value ?? {} } },
      metadata: table.metadata ?? {},
    } as unknown as TailorDBTypeRaw;
    await precompileTailorDBTypeScripts(type, sourceFile, undefined);
  };

  const loadHook = async (file: string, hook: string, loaded = hook) => {
    const createHook = vm.runInThisContext(`(${loaded})`) as () => unknown;
    await loadTable(`${file}\nexport const hooks = { create: ${hook} };\n`, {
      value: { hooks: { create: createHook } },
    });
    return assertDefined(getPrecompiledScriptExpr(createHook, "hooks.create"), "hook expr");
  };

  test.each([
    ["a constant", "const Event = { Paid: 7 };", "() => String(Event.Paid)"],
    ["an import", 'import { Event } from "./event";', "() => String(Event.Paid)"],
    [
      "an import of another file",
      'import { Temporal } from "./event";',
      "() => String(Temporal.Paid)",
    ],
    [
      "a constant that another one reads",
      "const Event = { Paid: 7 }; const PAID = Event.Paid;",
      "() => String(PAID)",
    ],
  ])("bundles %s named like a global", async (_, file, hook) => {
    const expr = await loadHook(file, hook);

    expect(vm.runInNewContext(expr, { _value: null, _principal: null, _now: null })).toBe("7");
  });

  test.each([
    ["only describes with a type", "declare const crypto: Crypto;", "() => crypto.randomUUID()"],
    [
      "imports from a Node.js module",
      'import crypto from "node:crypto";',
      "() => crypto.randomUUID()",
    ],
    [
      "imports from the SDK",
      'import { Temporal } from "@tailor-platform/sdk/runtime";',
      "() => Temporal.Now.instant().toString()",
    ],
    [
      "has a variable of, when the script comes from another file",
      'import { create } from "./shared"; const Event = { Paid: 7 };',
      "create",
      '() => new Event("x").type',
    ],
  ])(
    "inlines a script that uses a global that its file %s",
    async (_, file, hook, loaded = hook) => {
      const { value: expr, warnings } = await collectWarnings(() => loadHook(file, hook, loaded));

      expect(expr).not.toContain("module.exports");
      expect(warnings).toEqual([]);
    },
  );

  test.each([
    [
      "a constant reads a global that the file only describes with a type",
      "declare class Map { size: number }\nconst size = new Map().size;",
      "() => size",
    ],
    [
      "an import reads a global that the file has a class of",
      'import { sizeOf } from "./event";\nexport class Map {}',
      "() => sizeOf()",
    ],
    [
      "a function declared beside a constant uses a class",
      "class Limits {}\nconst size = 5, create = () => new Limits();",
      "() => size",
    ],
  ])("does not warn when %s", async (_, file, hook) => {
    const { warnings } = await collectWarnings(() => loadHook(file, hook));

    expect(warnings).toEqual([]);
  });

  test.each(["class Event { static Paid = 7; }", "enum Event { Paid = 7 }"])(
    "warns when a constant reads a global's name that the file gives to `%s`",
    async (file) => {
      const { warnings } = await collectWarnings(() =>
        loadHook(`${file}\nconst PAID = Event.Paid;`, "() => PAID"),
      );

      expect(warnings).toMatchObject([
        { type: "tailordbScriptNamesUnavailable", context: { names: ["Event"] } },
      ]);
    },
  );

  test.each([
    [
      "a class of the file named like a global",
      "class Event { static paid = 7; }",
      "() => String(Event.paid)",
      undefined,
      ["Event"],
    ],
    [
      "a parameter of the function that creates it, when the file has a variable of that name",
      'const limit = "top-level"; const make = (limit: string) => () => limit;',
      'make("from-factory")',
      '((limit) => () => limit)("from-factory")',
      ["limit"],
    ],
    [
      "the name of the function expression that creates it, when the file has a variable of that name",
      'const make = "top-level"; const create = function make() { return () => make.name; };',
      "create()",
      "(function make() { return () => make.name; })()",
      ["make"],
    ],
    [
      "a parameter of the function that creates it, named like a global",
      "const make = (Event: { Paid: number }) => () => String(Event.Paid);",
      "make({ Paid: 7 })",
      "((Event) => () => String(Event.Paid))({ Paid: 7 })",
      ["Event"],
    ],
    [
      "a parameter of the function that creates it, behind a typeof check",
      'const make = (limit?: string) => () => (typeof limit === "string" ? limit : "none");',
      'make("from-factory")',
      '((limit) => () => (typeof limit === "string" ? limit : "none"))("from-factory")',
      ["limit"],
    ],
    [
      "a variable of the file, when another function creates one with the same code",
      'const limit = "top-level"; export const make = (limit: string) => () => limit;',
      "() => limit",
      undefined,
      ["limit"],
    ],
    [
      "a parameter of the function that creates it and a class of the file",
      "class Rule { static max = 5; } const make = (limit: number) => () => limit + Rule.max;",
      "make(1)",
      "((limit) => () => limit + Rule.max)(1)",
      ["limit", "Rule"],
    ],
  ])("stops when a hook uses %s", async (_, file, hook, loaded, names) => {
    await expect(loadHook(file, hook, loaded)).rejects.toMatchObject({
      code: "TAILORDB_HOOK_UNRESOLVED_REFERENCE",
      context: { names },
    });
  });

  test.each([
    [
      "how to pass a value to a hook that a function creates",
      "const make = (limit: number) => () => limit;",
      "make(1)",
      "((limit) => () => limit)(1)",
      /^A function around this code sets limit, .*`\(args\) => atMost\(10\)\(args\)` in place of `atMost\(10\)`.* rename the variable there\.$/,
    ],
    [
      "which variables a hook can use when no function creates it",
      "class Limits { static max = 5; }",
      "() => Limits.max",
      undefined,
      /^Reference only variables that can be resolved from the source file/,
    ],
    [
      "both when a hook uses both",
      "class Rule { static max = 5; } const make = (limit: number) => () => limit + Rule.max;",
      "make(1)",
      "((limit) => () => limit + Rule.max)(1)",
      /^A function around this code sets limit, .* rename the variable there\. Reference only variables/,
    ],
  ])("says %s", async (_, file, hook, loaded, suggestion) => {
    await expect(loadHook(file, hook, loaded)).rejects.toMatchObject({
      suggestion: expect.stringMatching(suggestion),
    });
  });

  test("says how to call a function that creates a table validator, which takes two arguments", async () => {
    const check =
      "(limit) => (args, issues) => { if (args.newRecord.total > limit) issues('total', 'large'); }";

    await expect(
      loadTable(`const check = ${check};\nexport const validate = check(10);`, {
        metadata: { typeValidate: vm.runInThisContext(`(${check})(10)`) },
      }),
    ).rejects.toMatchObject({
      suggestion: expect.stringContaining(
        "`(args, issues) => check(10)(args, issues)` in place of `check(10)`",
      ),
    });
  });

  test("keeps apart what the hooks of a table take from outside", async () => {
    const create = vm.runInThisContext('() => make("from-factory")()') as () => unknown;
    const update = vm.runInThisContext("({ make }) => make") as () => unknown;

    await loadTable(
      'const limit = "top-level"; const make = (limit: string) => () => limit;\nexport const hooks = { create: () => make("from-factory")(), update: ({ make }) => make };',
      { value: { hooks: { create, update } } },
    );

    const expr = assertDefined(getPrecompiledScriptExpr(create, "hooks.create"), "hook expr");
    expect(vm.runInNewContext(expr, { _value: null, _principal: null, _now: null })).toBe(
      "from-factory",
    );
    expect(getPrecompiledScriptExpr(update, "hooks.update")).toContain("({ make }) => make");
  });

  test("bundles a function that calls itself in a function with the same code", async () => {
    const expr = await loadHook(
      "function depth(value: unknown): number { return Array.isArray(value) ? 1 + Math.max(...value.map((v) => depth(v))) : 0; }",
      "(v) => depth(v)",
    );

    expect(vm.runInNewContext(expr, { _value: null, _principal: null, _now: null })).toBe(0);
  });

  test.each([
    [
      "is a bound function",
      (value: number) => value > 5,
      'validate in table "Order" script is not valid',
    ],
    [
      "is a bound async function",
      async () => true,
      'validate in table "Order" must be synchronous',
    ],
  ])("names the table when a validator %s", async (_, validator, message) => {
    const bound = (validator as (value: number) => unknown).bind(null, 10);

    await expect(loadTable("", { value: { validate: [bound] } })).rejects.toThrow(message);
  });

  test("bundles a source constant that the script reads behind a typeof ternary guard", async () => {
    using tmp = tempDir("tailordb-script-typeof-guard-");
    const dir = tmp.dir;
    const sourceFile = join(dir, "type.ts");
    writeFileSync(sourceFile, 'const DEFAULT_VALUE = "configured";\n');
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

    await precompileTailorDBTypeScripts(type, sourceFile, undefined);

    expect(getPrecompiledScriptExpr(createHook, "hooks.create")).toContain("configured");
  });

  test("warns about each script that uses names it does not have on the platform", async () => {
    using tmp = tempDir("tailordb-script-unavailable-");
    const sourceFile = join(tmp.dir, "type.ts");
    writeFileSync(
      sourceFile,
      'import { randomUUID } from "node:crypto";\nconst { DEFAULT_VALUE } = { DEFAULT_VALUE: 5 };\nconst doubled = DEFAULT_VALUE * 2;\n',
    );
    const doubled = 0;
    const randomUUID = () => "";
    const type = {
      name: "Order",
      fields: {
        startedAt: { type: "string", metadata: { hooks: { create: () => performance.now() } } },
        doubled: {
          type: "string",
          metadata: {
            hooks: { create: () => doubled, update: () => randomUUID() },
            validate: [() => typeof performance === "undefined" || performance.now() > 0],
          },
        },
      },
      metadata: {},
    } as unknown as TailorDBTypeRaw;

    const { warnings } = await collectWarnings(async () => {
      await precompileTailorDBTypeScripts(type, sourceFile, undefined);
    });

    expect(warnings).toMatchObject([
      {
        type: "tailordbScriptNamesUnavailable",
        message: expect.stringContaining('hooks.create in table "Order" ('),
        context: {
          table: "Order",
          file: sourceFile,
          script: "hooks.create",
          names: ["performance"],
        },
      },
      { context: { script: "hooks.create", names: ["DEFAULT_VALUE"] } },
      {
        suggestion: expect.stringMatching(/^"node:crypto" is not available .*\nUse only /),
        context: { script: "hooks.update", names: ["node:crypto"] },
      },
    ]);
  });

  test("does not warn about a table validator that reads a source constant", async () => {
    using tmp = tempDir("tailordb-script-table-validator-");
    const sourceFile = join(tmp.dir, "type.ts");
    writeFileSync(sourceFile, 'const DEFAULT_VALUE = "configured";\n');
    const validate = (value: string, issue: (field: string) => void) => {
      if (value === DEFAULT_VALUE) issue("value");
    };
    const type = {
      name: "Order",
      fields: {},
      metadata: { typeValidate: validate },
    } as unknown as TailorDBTypeRaw;

    const { warnings } = await collectWarnings(async () => {
      await precompileTailorDBTypeScripts(type, sourceFile, undefined);
    });

    expect(getPrecompiledScriptExpr(validate, "typeValidate")).toContain("configured");
    expect(warnings).toEqual([]);
  });

  test("inlines a script that only reads an absent global behind a typeof guard", async () => {
    using tmp = tempDir("tailordb-script-typeof-global-");
    const dir = tmp.dir;
    const sourceFile = join(dir, "type.ts");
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

    await precompileTailorDBTypeScripts(type, sourceFile, undefined);

    expect(getPrecompiledScriptExpr(createHook, "hooks.create")).not.toContain("module.exports");
  });
});

describe("precompileTailorDBTypeScripts date default", () => {
  test("folds the configured date default into hook expressions", async () => {
    using tmp = tempDir("tailordb-script-date-default-");
    const dir = tmp.dir;
    const sourceFile = join(dir, "type.ts");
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

    await precompileTailorDBTypeScripts(type, sourceFile, undefined, "temporal");

    expect(getPrecompiledScriptExpr(createHook, "hooks.create", "temporal")).toMatch(
      /["'`]temporal["'`]/,
    );
  });

  test("keeps one expression per date default when applications share a hook", async () => {
    using tmp = tempDir("tailordb-script-date-default-shared-");
    const dir = tmp.dir;
    const sourceFile = join(dir, "type.ts");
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

    await precompileTailorDBTypeScripts(type, sourceFile, undefined, "legacy");
    await precompileTailorDBTypeScripts(type, sourceFile, undefined, "temporal");

    expect(getPrecompiledScriptExpr(createHook, "hooks.create", "legacy")).not.toMatch(
      /["'`]temporal["'`]/,
    );
    expect(getPrecompiledScriptExpr(createHook, "hooks.create", "temporal")).toMatch(
      /["'`]temporal["'`]/,
    );
  });
});
