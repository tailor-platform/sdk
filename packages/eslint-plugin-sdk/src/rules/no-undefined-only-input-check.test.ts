import { describe } from "vitest";
import { resolverSource, runRuleTests } from "./test-helpers.js";

const RULE = "no-undefined-only-input-check";
const INPUT =
  '{ id: t.uuid(), note: t.string({ optional: true }).description("n"), kind: t.enum(["a"], { optional: true }), tags: t.object({ optional: t.bool() }, { optional: true }) }';

function undefinedOnly(field: string): string {
  return `\`${field}\` is \`null\`, not \`undefined\`, when the client leaves a variable for it unset, so this check treats it as sent. Compare with \`null\` as well, for example \`!= null\`.`;
}

const invalid = (body: string, ...fields: string[]) => ({
  code: resolverSource({ input: INPUT, body }),
  errors: fields.map(undefinedOnly),
});
const valid = (body: string, input = INPUT) => resolverSource({ input, body });

describe("reports an optional input compared with undefined only", () => {
  runRuleTests(RULE, {
    invalid: [
      invalid("({ input }) => { if (input.note !== undefined) save(input.note); }", "note"),
      invalid("({ input }) => { if (undefined === input.note) return 1; }", "note"),
      invalid("(context) => ({ ...(context.input.kind !== undefined && { k: 1 }) })", "kind"),
      invalid("({ input }) => input.tags === undefined ? 0 : 1", "tags"),
      invalid("({ input }) => input.note !== undefined ? input.note : 'x'", "note"),
      invalid('({ input }) => input.note !== undefined && input.note !== "x"', "note"),
      invalid("({ input }) => input.note !== undefined && input.note > null", "note"),
      invalid(
        "({ input }) => { if (input.note !== undefined) set.note = input.note ?? null; }",
        "note",
      ),
      invalid(
        "({ input }) => { if (input.note !== undefined) a(); if (input.kind !== undefined) b(); }",
        "note",
        "kind",
      ),
    ],
  });
});

describe("follows aliases, destructuring, and nested functions", () => {
  runRuleTests(RULE, {
    invalid: [
      invalid("({ input: { note } }) => { if (note !== undefined) save(note); }", "note"),
      invalid("({ input: args }) => args.note !== undefined", "note"),
      invalid("({ input: { id, ...rest } }) => rest.note !== undefined", "note"),
      invalid("({ input }) => { const { note: n } = input; return n !== undefined; }", "note"),
      invalid(
        "(context) => { const { input } = context; return input.note !== undefined; }",
        "note",
      ),
      invalid(
        "(context) => { const note = context.input.note; return note !== undefined; }",
        "note",
      ),
      invalid("({ input }) => db.execute(async (trx) => input['note'] !== undefined)", "note"),
      {
        code: resolverSource({
          prelude: "function run({ input }) { return input.note !== undefined; }",
          input: INPUT,
          body: "run",
        }),
        errors: [undefinedOnly("note")],
      },
    ],
  });
});

describe("accepts a statement that also tests the input for null", () => {
  runRuleTests(RULE, {
    valid: [
      valid("({ input }) => { if (input.note !== undefined && input.note !== null) save(); }"),
      valid("({ input }) => { if (input.note === undefined || null === input.note) return 1; }"),
      valid(
        "({ input }) => { if (input.note !== undefined) { if (input.note === null) clear(); } }",
      ),
      valid("({ input }) => { const v = input.note === undefined ? 1 : input.note ? 2 : 3; }"),
      valid("({ input }) => { if (input.note !== undefined && input.note) save(); }"),
      valid("({ input }) => { if (input.note !== undefined && !input.note) clear(); }"),
      valid("({ input: { note } }) => { if (note !== undefined && note != null) save(); }"),
      valid("({ input: { note } }) => { if (note !== undefined && note) save(); }"),
      valid("({ input }) => { if (input.note !== undefined && input.note != undefined) save(); }"),
      valid(
        "({ input }) => { if (input.note === null) clear(); else if (input.note !== undefined) save(); }",
      ),
      valid(
        "({ input }) => { if (input.note !== null) { if (input.note !== undefined) save(); } }",
      ),
      valid(
        "({ input }) => { if (input.note) save(); else if (input.note !== undefined) clear(); }",
      ),
      valid("({ input }) => { if (input.note !== undefined) { if (input.note) save(); } }"),
      valid("({ input }) => save({ sent: input.note !== undefined, clear: input.note === null })"),
    ],
    invalid: [
      invalid(
        "({ input }) => { if (input.note !== undefined && input.kind !== null) save(); }",
        "note",
      ),
      invalid(
        "({ input }) => { if (input.note !== null) rows.map(() => input.note !== undefined); }",
        "note",
      ),
      invalid(
        "({ input }) => { if (input.kind === null) clear(); else if (input.note !== undefined) save(); }",
        "note",
      ),
    ],
  });
});

describe("accepts a comparison after an if that returns or throws on null", () => {
  runRuleTests(RULE, {
    valid: [
      valid(
        '({ input }) => { if (input.note === null) throw new Error("x"); return input.note !== undefined ? input.note : "d"; }',
      ),
      valid(
        '({ input }) => { if (input.note == null) return "none"; return input.note !== undefined; }',
      ),
      valid(
        "({ input }) => { if (input.note == undefined) return; return input.note !== undefined; }",
      ),
      valid(
        "({ input }) => { if (!input.note) { log(); return; } if (input.note !== undefined) save(); }",
      ),
      valid(
        "({ input }) => { if (input.note != null) save(); else return; return input.note !== undefined; }",
      ),
      valid(
        '({ input }) => { if (input.note) save(); else throw new Error("x"); return input.note !== undefined; }',
      ),
      valid(
        "({ input }) => { if (input.note == null) return; for (const r of rows) { if (input.note !== undefined) save(r); } }",
      ),
      valid(
        '({ input }) => { if (input.note === null || input.note === "") throw new Error("x"); if (input.note !== undefined) save(input.note); }',
      ),
      valid(
        "({ input }) => { if (input.note != null && ok) save(); else return; return input.note !== undefined; }",
      ),
    ],
    invalid: [
      invalid(
        "({ input }) => { if (input.note === null) log(); if (input.note !== undefined) save(); }",
        "note",
      ),
      invalid(
        "({ input }) => { if (input.note != null) return; if (input.note !== undefined) clear(); }",
        "note",
      ),
      invalid(
        "({ input }) => { if (input.note) return; if (input.note !== undefined) save(input.note); }",
        "note",
      ),
      invalid(
        "({ input }) => { if (input.note === undefined) return; if (input.note !== undefined) save(); }",
        "note",
        "note",
      ),
      invalid(
        "({ input }) => { if (input.note == null && ok) return; if (input.note !== undefined) save(); }",
        "note",
      ),
      invalid(
        "({ input }) => { if (input.note !== undefined) save(input.note); if (input.note == null) return; }",
        "note",
      ),
      invalid(
        "({ input }) => { check(); if (input.note == null) return; function check() { if (input.note !== undefined) save(input.note); } }",
        "note",
      ),
    ],
  });
});

describe("accepts comparisons that do not read an optional input", () => {
  runRuleTests(RULE, {
    valid: [
      valid("({ input }) => input.note != null"),
      valid("({ input }) => input.note == undefined"),
      valid("({ input }) => input.id !== undefined"),
      valid("({ input }) => input.note !== other"),
      valid("({ input }) => input.tags.optional !== undefined"),
      valid("({ input }) => input[key] !== undefined"),
      valid("({ input }) => { var a = b.x; var b = a.y; return a === undefined; }"),
      valid("imported"),
      `${resolverSource({ input: INPUT, body: "({ input }) => input.note" })}\nresolve({ input: { note: t.string({ optional: true }) }, body: ({ input }) => input.note !== undefined });`,
      'import { createResolver, t } from "@tailor-platform/sdk";\nexport default createResolver({ input: { note: t.string({ optional: true }) } });',
      valid("({ input }) => { const row = find(input.id); return row !== undefined; }"),
      valid(
        "({ input }) => { const update = { note: input.note }; return update.note !== undefined; }",
      ),
      valid("({ input }) => [1].map((input) => input.note !== undefined)"),
      valid("({ input }) => { let note = input.note; note = 'x'; return note !== undefined; }"),
      valid("({ input: { note = 'x' } }) => note !== undefined"),
      valid("({ caller }) => caller.note !== undefined"),
      valid("({ input }) => input.filter.note !== undefined"),
      valid(
        "({ input }) => input.note !== undefined",
        "{ note: t.string({ optional: true }), ...shared }",
      ),
      valid("({ input }) => input.note !== undefined", "{ note: t.string({ optional: flag }) }"),
      valid("({ input }) => input.note !== undefined", "shared"),
      'import { createResolver, t } from "another-sdk";\nexport default createResolver({ input: { note: t.string({ optional: true }) }, body: ({ input }) => input.note !== undefined });',
    ],
  });
});

describe("reads optional inputs reused from TailorDB fields and after a spread", () => {
  runRuleTests(RULE, {
    invalid: [
      {
        code: resolverSource({
          input: "{ ...shared, note: db.string({ optional: true }) }",
          body: "({ input }) => input.note !== undefined",
        }),
        errors: [undefinedOnly("note")],
      },
    ],
  });
});
