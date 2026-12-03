import { describe, expect, test, vi } from "vitest";
import { db } from "#/configure/services/tailordb/schema";
import { buildTableScripts, toSchemaOutputs } from "#/utils/test/internal";
import { parseFieldConfig } from "./field";
import {
  buildTypeScripts,
  computeSourceScriptHash,
  extractSourceScriptHash,
  type ScriptFieldConfig,
} from "./type-script";

describe("buildTypeScripts", () => {
  test("returns empty result when no field has hooks or validators", () => {
    const fields: Record<string, ScriptFieldConfig> = {
      id: { type: "uuid" },
      name: { type: "string" },
    };
    expect(buildTypeScripts(fields)).toEqual({});
  });

  test("aggregates field hooks into one script binding a shared timestamp", () => {
    const fields: Record<string, ScriptFieldConfig> = {
      createdAt: {
        type: "datetime",
        hooks: { create: { expr: "_now" } },
      },
      updatedAt: {
        type: "datetime",
        hooks: { create: { expr: "_now" }, update: { expr: "_now" } },
      },
    };

    const { typeHook, typeValidate } = buildTypeScripts(fields);
    expect(typeValidate).toBeUndefined();

    // A single `new Date()` is bound once and dispatched to every field.
    const createExpr = typeHook?.create?.expr ?? "";
    expect(createExpr.match(/new Date\(\)/g)).toHaveLength(1);
    expect(createExpr).toContain('"createdAt": ((_value) => (_now))(_input["createdAt"])');
    expect(createExpr).toContain('"updatedAt": ((_value) => (_now))(_input["updatedAt"])');

    // createdAt has no update hook, so the update script only touches updatedAt.
    const updateExpr = typeHook?.update?.expr ?? "";
    expect(updateExpr).toContain('"updatedAt":');
    expect(updateExpr).not.toContain('"createdAt":');
  });

  test("embeds the invoker normalization once per table instead of once per field hook", () => {
    const type = db.table("Widget", {
      a: db.string().hooks({ create: ({ input }) => input ?? "a" }),
      b: db.string().hooks({ create: ({ input }) => input ?? "b" }),
      c: db.string().hooks({ create: ({ input }) => input ?? "c" }),
    });
    const schema = toSchemaOutputs({ Widget: type });
    const fields: Record<string, ScriptFieldConfig> = {
      a: parseFieldConfig(schema.Widget!.fields.a!),
      b: parseFieldConfig(schema.Widget!.fields.b!),
      c: parseFieldConfig(schema.Widget!.fields.c!),
    };

    const createExpr = buildTypeScripts(fields).typeHook?.create?.expr ?? "";

    expect(createExpr.match(/USER_TYPE_MACHINE_USER/g)).toHaveLength(1);
  });

  test("delivers one normalized invoker to a field hook, a table-level hook, and table-level validate", () => {
    const type = db
      .table("Widget", {
        name: db
          .string()
          .hooks({ create: ({ input, invoker }) => invoker?.type ?? input ?? "unknown" }),
        code: db.string().validate(({ value }) => (value ? undefined : "required")),
      })
      .hooks({ create: ({ input }) => ({ name: `${input.name}-typed` }) })
      .validate(({ invoker }, issues) => {
        if (!invoker) issues("name", "missing invoker");
      });

    const { typeHook, typeValidate } = buildTableScripts(type);
    const createExpr = typeHook?.create?.expr ?? "";
    const validateExpr = typeValidate?.create?.expr ?? "";

    // The mapping is generated once for the type, not once per hook/validator.
    expect(createExpr.match(/USER_TYPE_MACHINE_USER/g)).toHaveLength(1);
    expect(validateExpr.match(/USER_TYPE_MACHINE_USER/g)).toHaveLength(1);

    const rawUser = { type: "USER_TYPE_MACHINE_USER", id: "11111111-1111-1111-1111-111111111111" };
    const created = new Function("_input", "_oldRecord", "user", `return ${createExpr}`)(
      { name: "orig" },
      null,
      rawUser,
    );
    expect(created.name).toBe("machine_user-typed");

    const errors = new Function("_newRecord", "_oldRecord", "user", `return ${validateExpr}`)(
      { name: "orig", code: "c" },
      null,
      rawUser,
    );
    expect(errors).toEqual({});
  });

  test("reconstructs nested objects so unhooked siblings are preserved", () => {
    const fields: Record<string, ScriptFieldConfig> = {
      profile: {
        type: "nested",
        fields: {
          displayName: { type: "string", hooks: { create: { expr: "_value.trim()" } } },
          contact: {
            type: "nested",
            fields: {
              email: { type: "string", hooks: { create: { expr: "_value.toLowerCase()" } } },
            },
          },
        },
      },
    };

    const createExpr = buildTypeScripts(fields).typeHook?.create?.expr ?? "";
    const run = new Function("_input", `return ${createExpr}\n`);
    expect(
      run({
        profile: {
          displayName: " Alice ",
          locale: "ja",
          contact: { email: "A@EXAMPLE.COM", phone: "123" },
        },
      }),
    ).toEqual({
      profile: {
        displayName: "Alice",
        locale: "ja",
        contact: { email: "a@example.com", phone: "123" },
      },
    });
  });

  test("applies default as ?? fallback after hook on create only", () => {
    const fields: Record<string, ScriptFieldConfig> = {
      status: {
        type: "enum",
        default: "active",
        hooks: { create: { expr: "_value" } },
      },
      name: {
        type: "string",
        default: "unnamed",
      },
    };

    const { typeHook } = buildTypeScripts(fields);
    const createExpr = typeHook?.create?.expr ?? "";

    // hook + default: hookResult ?? defaultValue
    expect(createExpr).toContain('"status": ((_value) => (_value))(_input["status"]) ?? "active"');
    // default only: input ?? defaultValue
    expect(createExpr).toContain('"name": _input["name"] ?? "unnamed"');

    // defaults are create-only — update script should not include them
    expect(typeHook?.update).toBeUndefined();
  });

  test("fills 'now' defaults with the operation's datetime and its UTC date and time", () => {
    const now = new Date("2026-04-15T23:30:45.678Z");
    vi.stubEnv("TZ", "Asia/Tokyo");
    vi.useFakeTimers({ toFake: ["Date"], now });
    try {
      const fields: Record<string, ScriptFieldConfig> = {
        createdAt: { type: "datetime", default: "now" },
        startDate: { type: "date", default: "now" },
        startTime: { type: "time", default: "now" },
        label: { type: "string", default: "now" },
        dueDate: { type: "date", default: "2020-01-01" },
      };

      const createExpr = buildTypeScripts(fields).typeHook?.create?.expr ?? "";
      const created = new Function("_input", "_oldRecord", "user", `return ${createExpr}`)(
        {},
        null,
        null,
      );
      expect(created).toEqual({
        createdAt: now,
        startDate: "2026-04-15",
        startTime: "23:30",
        label: "now",
        dueDate: "2020-01-01",
      });
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });

  test("builds a validate script that runs all validators and collects all errors", () => {
    const fields: Record<string, ScriptFieldConfig> = {
      age: {
        type: "integer",
        validate: [
          { script: { expr: "_value >= 0" }, errorMessage: "" },
          { script: { expr: "_value < 200" }, errorMessage: "" },
        ],
      },
    };

    const { typeValidate, typeHook } = buildTypeScripts(fields);
    expect(typeHook).toBeUndefined();

    const createExpr = typeValidate?.create?.expr ?? "";
    expect(typeValidate?.update?.expr).toBe(createExpr);
    expect(createExpr).toContain("const __errs = {}");
    expect(createExpr).toContain('const _value = _newRecord["age"]');
    expect(createExpr).not.toContain("_oldValue");
    expect(createExpr).toContain("(_value >= 0)");
    expect(createExpr).toContain("(_value < 200)");
    expect(createExpr).toContain('if (typeof __r === "string") { __errs["age"] = __r; }');
    expect(createExpr).toContain("return __errs");
    expect(createExpr).not.toContain("new Date()");
  });

  test("includes table-level validate with __issues function", () => {
    const typeValidateExpr =
      '(({ newRecord }) => { if (newRecord.start > newRecord.end) __issues("start", "bad"); })({ newRecord: _newRecord, oldRecord: _oldRecord }, __issues)';

    const { typeValidate } = buildTypeScripts({}, { typeValidateExpr });
    const expr = typeValidate?.create?.expr ?? "";
    expect(typeValidate?.update?.expr).toBe(expr);
    expect(expr).toContain("const __errs = {}");
    expect(expr).toContain("const __issues = (f, m) => { __errs[f] = m; }");
    expect(expr).toContain(typeValidateExpr);
    expect(expr).toContain("return __errs");
  });

  test("combines field validators and table-level validate in one script", () => {
    const fields: Record<string, ScriptFieldConfig> = {
      name: {
        type: "string",
        validate: [{ script: { expr: "checkName(_value)" }, errorMessage: "" }],
      },
    };
    const typeValidateExpr = "typeValidateFn({ newRecord: _newRecord }, __issues)";

    const { typeValidate } = buildTypeScripts(fields, { typeValidateExpr });
    const expr = typeValidate?.create?.expr ?? "";
    expect(expr).toContain('const _value = _newRecord["name"]');
    expect(expr).toContain("const __issues = (f, m) => { __errs[f] = m; }");
    expect(expr).toContain(typeValidateExpr);
  });

  test("throws on defaults on nested array inner fields", () => {
    const fields: Record<string, ScriptFieldConfig> = {
      items: {
        type: "nested",
        array: true,
        fields: {
          status: { type: "string", default: "pending" },
        },
      },
    };

    expect(() => buildTypeScripts(fields)).toThrow(
      '.default() cannot be used on nested inner field "status"',
    );
  });

  test("validates per element in nested array fields with indexed error paths", () => {
    const fields: Record<string, ScriptFieldConfig> = {
      items: {
        type: "nested",
        array: true,
        fields: {
          name: {
            type: "string",
            validate: [
              { script: { expr: '_value.length > 0 ? undefined : "required"' }, errorMessage: "" },
            ],
          },
        },
      },
    };

    const expr = buildTypeScripts(fields).typeValidate?.create?.expr ?? "";
    expect(expr).toContain('(_newRecord["items"] || []).forEach((__el, __idx) => {');
    expect(expr).toContain('const _value = __el["name"]');
    expect(new Function("_newRecord", `return ${expr}`)({ items: [{ name: "" }] })).toEqual({
      "items[0].name": "required",
    });
  });

  test("nested array forEach terminates with semicolon to prevent ASI with table-level validate", () => {
    const fields: Record<string, ScriptFieldConfig> = {
      items: {
        type: "nested",
        array: true,
        fields: {
          qty: {
            type: "integer",
            validate: [{ script: { expr: "_value > 0" }, errorMessage: "" }],
          },
        },
      },
    };
    const typeValidateExpr = "fn({ newRecord: _newRecord }, __issues)";

    const { typeValidate } = buildTypeScripts(fields, { typeValidateExpr });
    const expr = typeValidate?.create?.expr ?? "";
    expect(expr).toContain("});");

    const _newRecord = { items: [{ qty: 1 }] }; // eslint-disable-line
    const fn = () => {}; // eslint-disable-line
    expect(() =>
      new Function("_newRecord", "_oldRecord", "fn", `return ${expr}`)(_newRecord, null, fn),
    ).not.toThrow();
  });

  test.each([
    ["array", true],
    ["object", false],
  ])("skips a nested %s with no defaults or validators", (_label, array) => {
    const fields: Record<string, ScriptFieldConfig> = {
      items: {
        type: "nested",
        array,
        fields: {
          name: { type: "string" },
        },
      },
    };
    expect(buildTypeScripts(fields)).toEqual({});
  });

  test("skips nested object child validators when parent is absent", () => {
    const fields: Record<string, ScriptFieldConfig> = {
      address: {
        type: "nested",
        fields: {
          city: {
            type: "string",
            validate: [
              { script: { expr: '_value.length > 0 ? undefined : "required"' }, errorMessage: "" },
            ],
          },
        },
      },
    };

    const expr = buildTypeScripts(fields).typeValidate?.create?.expr ?? "";

    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const run = (record: unknown) => new Function("_newRecord", `return ${expr}`)(record);
    expect(run({ address: null })).toEqual({});
    expect(run({ address: { city: "" } })).toEqual({ "address.city": "required" });
  });

  test("captures _invoker safely so scripts work when Platform does not inject it", () => {
    const fields: Record<string, ScriptFieldConfig> = {
      createdAt: {
        type: "datetime",
        hooks: { create: { expr: "_now" } },
      },
    };
    const typeHookExpr = {
      create: "(({ input }) => ({ computed: input.a }))({ input: _input, invoker: _invoker })",
    };

    const { typeHook } = buildTypeScripts(fields, { typeHookExpr });

    const hookExpr = typeHook?.create?.expr ?? "";
    expect(hookExpr).toMatch(/^\(\(_invoker\) =>/);
    expect(hookExpr).toContain('typeof _invoker !== "undefined" ? _invoker : undefined');

    const validateExpr =
      buildTypeScripts(
        { x: { type: "string", validate: [{ script: { expr: "true" }, errorMessage: "" }] } },
        { typeValidateExpr: "fn(_invoker)" },
      ).typeValidate?.create?.expr ?? "";
    expect(validateExpr).toMatch(/^\(\(_invoker\) =>/);
    expect(validateExpr).toContain('typeof _invoker !== "undefined" ? _invoker : undefined');
  });

  test("table-level hook receives field-level results as input, not raw _input", () => {
    const fields: Record<string, ScriptFieldConfig> = {
      status: { type: "string", default: "active" },
    };
    const typeHookExpr = {
      create:
        "(({ input }) => ({ label: input.status }))({ input: _input, oldRecord: _oldRecord, invoker: _invoker, now: _now })",
    };

    const { typeHook } = buildTypeScripts(fields, { typeHookExpr });
    const expr = typeHook?.create?.expr ?? "";

    // Field-level result is bound to __fl
    expect(expr).toContain("const __fl =");
    expect(expr).toContain('"status": _input["status"] ?? "active"');

    // Table-level hook receives field-level result via IIFE that shadows _input
    expect(expr).toContain("((_input) =>");
    expect(expr).toContain("Object.assign({}, _input, __fl)");

    // Final result merges field-level and table-level
    expect(expr).toContain("Object.assign({}, __fl,");
  });

  test("field-level + table-level hook evaluates correctly at runtime", () => {
    const fields: Record<string, ScriptFieldConfig> = {
      name: { type: "string", hooks: { create: { expr: "_value.trim()" } } },
    };
    const typeHookExpr = {
      create:
        "(({ input }) => ({ upper: input.name.toUpperCase() }))({ input: _input, oldRecord: _oldRecord, invoker: _invoker, now: _now })",
    };

    const { typeHook } = buildTypeScripts(fields, { typeHookExpr });
    const expr = typeHook?.create?.expr ?? "";

    // Evaluate the generated expression with a mock _input
    const _input = { name: "  hello  " }; // eslint-disable-line
    const _oldRecord = null; // eslint-disable-line
    const result = new Function("_input", "_oldRecord", `return ${expr}`)(_input, _oldRecord);
    // Field-level hook trims name
    expect(result.name).toBe("hello");
    // Table-level hook sees trimmed input and uppercases it
    expect(result.upper).toBe("HELLO");
  });

  test("update table-level hook falls back to oldRecord via _oldRecord", () => {
    const fields: Record<string, ScriptFieldConfig> = {
      createdAt: {
        type: "datetime",
        hooks: { create: { expr: "_now" } },
      },
      updatedAt: {
        type: "datetime",
        hooks: { create: { expr: "_now" }, update: { expr: "_now" } },
      },
    };
    const typeHookExpr = {
      create:
        "(({ input }) => ({ label: `${input.name} Bundle` }))({ input: _input, oldRecord: _oldRecord, invoker: _invoker, now: _now })",
      update:
        "(({ input, oldRecord }) => ({ label: `${input.name ?? oldRecord.name} Bundle` }))({ input: _input, oldRecord: _oldRecord, invoker: _invoker, now: _now })",
    };

    const { typeHook } = buildTypeScripts(fields, { typeHookExpr });

    // UPDATE: input has no name, oldRecord has name
    const updateExpr = typeHook?.update?.expr ?? "";
    const _input = { items: [{ productName: "Item", qty: 3, unitPrice: 5.0 }] }; // eslint-disable-line
    const _oldRecord = {
      // eslint-disable-line
      id: "abc",
      name: "Stable",
      label: "Stable Bundle",
      items: [{ productName: "Item", qty: 1, unitPrice: 5.0 }],
      createdAt: "2025-01-01T00:00:00Z",
      updatedAt: "2025-01-01T00:00:00Z",
    };
    const result = new Function("_input", "_oldRecord", `return ${updateExpr}`)(_input, _oldRecord);
    expect(result.label).toBe("Stable Bundle");
  });

  test("passes omitted array values as old values to child update hooks", () => {
    const qty = { type: "integer", hooks: { update: { expr: "_value ?? (_oldValue + 1)" } } };
    const fields: Record<string, ScriptFieldConfig> = {
      items: {
        type: "nested",
        array: true,
        fields: {
          qty,
          extras: { type: "nested", array: true, fields: { qty } },
        },
      },
    };
    const expr = buildTypeScripts(fields).typeHook!.update!.expr;
    const update = new Function("_input", "_oldRecord", `return ${expr}\n`);
    const oldRecord = Object.freeze({
      items: Object.freeze([
        Object.freeze({ qty: 3, extras: Object.freeze([Object.freeze({ qty: 10 })]) }),
      ]),
    });

    expect(update({}, oldRecord)).toEqual({ items: [{ qty: 4, extras: [{ qty: 11 }] }] });
    expect(update({ items: [{ qty: 8, extras: [{ qty: 9 }] }] }, oldRecord)).toEqual({
      items: [{ qty: 8, extras: [{ qty: 9 }] }],
    });
  });
});

describe("computeSourceScriptHash", () => {
  test("returns undefined when no script-relevant data exists", () => {
    expect(computeSourceScriptHash({ id: { type: "uuid" } })).toBeUndefined();
    expect(computeSourceScriptHash({})).toBeUndefined();
  });

  test.each<[string, Record<string, ScriptFieldConfig>]>([
    ["hooks", { name: { type: "string", hooks: { create: { expr: "_value.trim()" } } } }],
    [
      "validators",
      {
        age: { type: "integer", validate: [{ script: { expr: "_value >= 0" }, errorMessage: "" }] },
      },
    ],
  ])("returns a 16-char hex string when %s exist", (_label, fields) => {
    expect(computeSourceScriptHash(fields)).toMatch(/^[0-9a-f]{16}$/);
  });

  test("changes when a hook expression changes", () => {
    const a = computeSourceScriptHash({
      name: { type: "string", hooks: { create: { expr: "_value.trim()" } } },
    });
    const b = computeSourceScriptHash({
      name: { type: "string", hooks: { create: { expr: "_value.toLowerCase()" } } },
    });
    expect(a).not.toBe(b);
  });

  test.each<[string, (expr: string) => Parameters<typeof computeSourceScriptHash>[1]]>([
    ["typeHookExpr.create", (expr) => ({ typeHookExpr: { create: expr } })],
    ["typeHookExpr.update", (expr) => ({ typeHookExpr: { update: expr } })],
    ["typeValidateExpr", (expr) => ({ typeValidateExpr: expr })],
  ])("changes when %s changes", (_label, options) => {
    expect(computeSourceScriptHash({}, options("exprA"))).not.toBe(
      computeSourceScriptHash({}, options("exprB")),
    );
  });

  test("is insensitive to field insertion order", () => {
    const a = computeSourceScriptHash({
      alpha: { type: "string", hooks: { create: { expr: "a" } } },
      beta: { type: "string", hooks: { create: { expr: "b" } } },
    });
    const b = computeSourceScriptHash({
      beta: { type: "string", hooks: { create: { expr: "b" } } },
      alpha: { type: "string", hooks: { create: { expr: "a" } } },
    });
    expect(a).toBe(b);
  });

  test("does not depend on the runtime's default locale", () => {
    const fields: Record<string, ScriptFieldConfig> = {
      checkedAt: { type: "datetime", hooks: { update: { expr: "_now" } } },
      hidden: { type: "boolean", default: false },
    };
    const expected = computeSourceScriptHash(fields);

    const { localeCompare } = String.prototype;
    using _czechDefault = vi.spyOn(String.prototype, "localeCompare").mockImplementation(function (
      this: string,
      that,
      locales = "cs",
      options,
    ) {
      return localeCompare.call(this, that, locales, options);
    });

    expect(computeSourceScriptHash(fields)).toBe(expected);
  });

  test("includes nested field scripts in hash", () => {
    const hashWithNestedValidator = (expr: string) =>
      computeSourceScriptHash({
        profile: {
          type: "nested",
          fields: {
            email: { type: "string", validate: [{ script: { expr }, errorMessage: "" }] },
          },
        },
      });
    const withoutNested = computeSourceScriptHash({
      profile: { type: "nested", fields: { email: { type: "string" } } },
    });
    expect(hashWithNestedValidator('_value.includes("@")')).not.toBe(
      hashWithNestedValidator("_value.length > 0"),
    );
    expect(withoutNested).toBeUndefined();
  });
});

describe("extractSourceScriptHash", () => {
  test("extracts hash from expr with hash suffix", () => {
    const expr = "((_invoker) => { return {}; })() // @sdk-source-hash:abcdef0123456789";
    expect(extractSourceScriptHash(expr)).toBe("abcdef0123456789");
  });

  test("returns undefined when no hash is present", () => {
    expect(extractSourceScriptHash("((_invoker) => { return {}; })()")).toBeUndefined();
  });
});

describe("buildTypeScripts hash embedding", () => {
  test("embeds hash in generated hook expr", () => {
    const fields: Record<string, ScriptFieldConfig> = {
      createdAt: { type: "datetime", hooks: { create: { expr: "_now" } } },
    };
    const { typeHook } = buildTypeScripts(fields);
    const expr = typeHook?.create?.expr ?? "";
    const hash = extractSourceScriptHash(expr);
    expect(hash).toMatch(/^[0-9a-f]{16}$/);
    expect(hash).toBe(computeSourceScriptHash(fields));
  });

  test("embeds same hash in all generated exprs", () => {
    const fields: Record<string, ScriptFieldConfig> = {
      name: {
        type: "string",
        hooks: { create: { expr: "_value.trim()" }, update: { expr: "_value.trim()" } },
        validate: [{ script: { expr: "_value.length > 0" }, errorMessage: "required" }],
      },
    };
    const { typeHook, typeValidate } = buildTypeScripts(fields);
    const hashes = [
      extractSourceScriptHash(typeHook?.create?.expr ?? ""),
      extractSourceScriptHash(typeHook?.update?.expr ?? ""),
      extractSourceScriptHash(typeValidate?.create?.expr ?? ""),
      extractSourceScriptHash(typeValidate?.update?.expr ?? ""),
    ];
    expect(new Set(hashes).size).toBe(1);
    expect(hashes[0]).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe("fields a record has no value for", () => {
  const runValidate = (
    type: Parameters<typeof buildTableScripts>[0],
    newRecord: unknown,
    oldRecord: unknown = null,
  ): Record<string, string> => {
    const expr = buildTableScripts(type).typeValidate?.create?.expr ?? "";
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    return new Function("_newRecord", "_oldRecord", "user", `return ${expr}`)(
      newRecord,
      oldRecord,
      null,
    );
  };

  const shortNote = db
    .string({ optional: true })
    .validate(({ value }) => (value === null || value.length <= 3 ? undefined : "too long"));

  test("runs an optional field's validators only when the record has the field", () => {
    const type = db.table("Item", {
      note: db
        .string({ optional: true })
        .validate(({ value }) =>
          value === null ? "null" : value.length <= 3 ? undefined : "long",
        ),
    });

    expect(runValidate(type, {})).toEqual({});
    expect(runValidate(type, { note: null })).toEqual({ note: "null" });
    expect(runValidate(type, { note: "long" })).toEqual({ note: "long" });
  });

  test("skips a required field's validators when its value is null", () => {
    const type = db.table("Item", {
      name: db.string().validate(({ value }) => (value.length > 0 ? undefined : "empty")),
    });

    expect(runValidate(type, { name: null })).toEqual({});
    expect(runValidate(type, {})).toEqual({});
    expect(runValidate(type, { name: "" })).toEqual({ name: "empty" });
  });

  test("skips validators of nested members the record has no value for", () => {
    const type = db.table("Item", {
      address: db.object({ zip: shortNote }),
      lines: db.object({ memo: shortNote }, { array: true }),
    });

    expect(runValidate(type, { address: {}, lines: [{}, { memo: "long" }] })).toEqual({
      "lines[1].memo": "too long",
    });
  });

  test("does not read a field named after an Object.prototype member from the prototype", () => {
    const type = db.table("Item", {
      toString: db
        .string({ optional: true })
        .validate(({ value }) =>
          value === null || typeof value === "string" ? undefined : "not a string",
        ),
      toLocaleString: db
        .string()
        .validate(({ value }) => (typeof value === "string" ? undefined : "not a string")),
    });

    const nested = db.table("Item", {
      toString: db.object({ memo: shortNote }, { array: true, optional: true }),
      valueOf: db.object({ name: shortNote }, { optional: true }),
    });

    expect(runValidate(type, {})).toEqual({});
    expect(runValidate(nested, {})).toEqual({});
  });

  test("passes the table validator null for fields, id, and serial fields the record has no value for", () => {
    const type = db
      .table("Item", {
        note: db.string({ optional: true }),
        toString: db.string({ optional: true }),
        seq: db.int().serial({ start: 1 }),
        address: db.object({ zip: db.string({ optional: true }) }, { optional: true }),
        lines: db.object({ memo: db.string({ optional: true }) }, { array: true, optional: true }),
      })
      .validate(({ newRecord, oldRecord }, issues) => {
        const seen = [
          newRecord.note,
          newRecord.toString,
          newRecord.id,
          newRecord.seq,
          newRecord.address?.zip,
          newRecord.lines?.[0]?.memo,
          oldRecord,
        ];
        issues("note", seen.map((v) => (v === null ? "null" : typeof v)).join(","));
      });

    expect(runValidate(type, { address: {}, lines: [{}] })).toEqual({
      note: "null,null,null,null,null,null,null",
    });
    expect(runValidate(type, { address: null })).toEqual({
      note: "null,null,null,null,undefined,undefined,null",
    });
    expect(runValidate(type, { address: null, lines: [null] })).toEqual({
      note: "null,null,null,null,undefined,undefined,null",
    });
  });

  test("passes the table validator an old record with null for fields it has no value for", () => {
    const type = db
      .table("Item", { title: db.string(), note: db.string({ optional: true }) })
      .validate(({ newRecord, oldRecord }, issues) => {
        if (newRecord.note === null && oldRecord?.note === null) issues("note", "both null");
      });

    const stored = { id: "1", title: "t" };
    expect(runValidate(type, { ...stored, title: "u" }, stored)).toEqual({ note: "both null" });
  });

  test("passes the table update hook an old record with null for fields it has no value for", () => {
    const type = db
      .table("Item", { title: db.string(), note: db.string({ optional: true }) })
      .hooks({ update: ({ oldRecord }) => ({ title: oldRecord.note === null ? "none" : "some" }) });

    const { typeHook } = buildTableScripts(type);
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const updated = new Function(
      "_input",
      "_oldRecord",
      "user",
      `return ${typeHook?.update?.expr}`,
    )({}, { id: "1", title: "t" }, null);
    expect(updated).toEqual({ title: "none" });
  });

  test("leaves the table create hook, whose oldRecord is always null, unfilled", () => {
    const type = db
      .table("Item", { title: db.string(), note: db.string({ optional: true }) })
      .hooks({ create: () => ({ title: "t" }), update: () => ({ title: "u" }) });

    const { typeHook } = buildTableScripts(type);
    expect(typeHook?.update?.expr).toContain("__fill");
    expect(typeHook?.create?.expr).not.toContain("__fill");
  });

  test("embeds the presence helper only in scripts with field validators", () => {
    const tableOnly = buildTableScripts(
      db.table("Item", { note: db.string({ optional: true }) }).validate(() => {}),
    );

    expect(tableOnly.typeValidate?.create?.expr).not.toContain("__has");
  });

  test("leaves the record that field validators read unfilled", () => {
    const type = db
      .table("Item", {
        title: db.string(),
        note: db
          .string({ optional: true })
          .validate(({ value }) => (value === null ? "ran with null" : undefined)),
      })
      .validate(({ newRecord }, issues) => {
        if (newRecord.note === null) issues("title", "note is null");
      });

    expect(runValidate(type, { title: "t" })).toEqual({ title: "note is null" });
  });
});
