import { existsSync, writeFileSync } from "node:fs";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import { join } from "pathe";
import { aroundEach, describe, expect, test, vi } from "vitest";
import { db } from "#/configure/services/tailordb/schema";
import { getPrecompiledScriptExpr } from "#/parser/service/tailordb/hooks-validate-precompiled-expr";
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
  ])("bundles a source constant that the script reads in %s", async (_, createHook) => {
    using tmp = tempDir("tailordb-script-outside-name-");
    const sourceFile = join(tmp.dir, "type.ts");
    writeFileSync(sourceFile, 'const DEFAULT_VALUE = "configured";\n');
    const type = {
      name: "SharedType",
      fields: { value: { type: "string", metadata: { hooks: { create: createHook } } } },
      metadata: {},
    } as unknown as TailorDBTypeRaw;

    await precompileTailorDBTypeScripts(type, sourceFile, undefined);

    expect(getPrecompiledScriptExpr(createHook, "hooks.create")).toContain("configured");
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
