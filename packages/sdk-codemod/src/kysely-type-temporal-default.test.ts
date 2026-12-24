import { describe, expect, test } from "vitest";
import { getApplicableCodemods } from "./registry";
import { runCodemods } from "./runner";
import { reviewThroughRunner, runnableCodemod } from "./test-helpers/codemods";
import { createProject } from "./test-helpers/project";

const ID = "v3/kysely-type-temporal-default";
const IMPORT = 'import { kyselyTypePlugin } from "@tailor-platform/sdk/plugin/kysely-type";';

function lines(...source: string[]): string {
  return `${source.join("\n")}\n`;
}

describe("v3/kysely-type-temporal-default", () => {
  test.each([
    {
      form: "an object",
      before: ['kyselyTypePlugin({ distPath: "./db.ts" });'],
      after: ['kyselyTypePlugin({ temporal: false, distPath: "./db.ts" });'],
    },
    {
      form: "an object on several lines",
      before: ["kyselyTypePlugin({", "  // Generated.", '  distPath: "./db.ts",', "});"],
      after: [
        "kyselyTypePlugin({",
        "  temporal: false,",
        "  // Generated.",
        '  distPath: "./db.ts",',
        "});",
      ],
    },
    {
      form: "no argument",
      before: ["kyselyTypePlugin();"],
      after: ["kyselyTypePlugin({ temporal: false });"],
    },
    {
      form: "an empty object",
      before: ["kyselyTypePlugin({});"],
      after: ["kyselyTypePlugin({ temporal: false });"],
    },
    {
      form: "a constant several calls take, beside a parameter of its name",
      before: [
        "export const paths = generated.map((options) => options.distPath);",
        'const options = { distPath: "./db.ts" } as const;',
        "export const plugins = [kyselyTypePlugin(options), kyselyTypePlugin(options)];",
        "export const make = () => kyselyTypePlugin(options);",
      ],
      after: [
        "export const paths = generated.map((options) => options.distPath);",
        'const options = { temporal: false, distPath: "./db.ts" } as const;',
        "export const plugins = [kyselyTypePlugin(options), kyselyTypePlugin(options)];",
        "export const make = () => kyselyTypePlugin(options);",
      ],
    },
    {
      form: "a spread of a constant that omits the option",
      before: [
        'const shared: { distPath: string } = { distPath: "./db.ts" };',
        "kyselyTypePlugin({ ...shared, decimal: true });",
      ],
      after: [
        'const shared: { distPath: string } = { distPath: "./db.ts" };',
        "kyselyTypePlugin({ temporal: false, ...shared, decimal: true });",
      ],
    },
  ])("adds `temporal: false` to $form", async ({ before, after }) => {
    expect(await reviewThroughRunner(ID, lines(IMPORT, ...before))).toEqual({
      transformed: lines(IMPORT, ...after),
      findings: [],
    });
  });

  test.each([
    [
      'import { kyselyTypePlugin as kysely } from "@tailor-platform/sdk/plugin/kysely-type";',
      "kysely",
    ],
    ['import * as kt from "@tailor-platform/sdk/plugin/kysely-type";', "kt.kyselyTypePlugin"],
  ])("follows %s", async (statement, callee) => {
    const { transformed } = await reviewThroughRunner(
      ID,
      lines(statement, `${callee}({ contentMapper: true });`),
    );
    expect(transformed).toBe(
      lines(statement, `${callee}({ temporal: false, contentMapper: true });`),
    );
  });

  test.each([
    ["sets the option", IMPORT, ['kyselyTypePlugin({ distPath: "./db.ts", temporal: true });']],
    [
      "sets it in a constant",
      IMPORT,
      ['const options = { distPath: "./db.ts", temporal: true };', "kyselyTypePlugin(options);"],
    ],
    [
      "sets it in a spread constant",
      IMPORT,
      [
        "const base = { temporal: true };",
        "const shared = { ...base };",
        'kyselyTypePlugin({ distPath: "./db.ts", ...shared, ...more });',
      ],
    ],
    [
      "calls another module's function",
      'import { kyselyTypePlugin } from "./plugins";',
      [
        'import { KyselyGeneratorID } from "@tailor-platform/sdk/plugin/kysely-type";',
        'kyselyTypePlugin({ distPath: "./db.ts", id: KyselyGeneratorID });',
      ],
    ],
    [
      "only names its type",
      IMPORT,
      ["export type Options = Parameters<typeof kyselyTypePlugin>[0];"],
    ],
  ])("leaves a file that %s", async (_, statement, source) => {
    expect(await reviewThroughRunner(ID, lines(statement, ...source))).toEqual({
      transformed: null,
      findings: [],
    });
  });

  const unread = (what: string) =>
    `${what}, so the codemod cannot tell whether they set \`temporal\`, whose default v3 changes to \`true\`. If they do not, set \`temporal: false\` to keep the \`Date\` and string columns.`;

  const typed =
    "v3 changes the default of `temporal` to `true`, and the options have a type annotation or `satisfies`, which may not allow the option. Set `temporal: false` there to keep the `Date` and string columns.";

  test.each([
    {
      form: "an imported constant",
      source: ['import { options } from "./options";', "kyselyTypePlugin(options);"],
      message: unread("The options are not an object literal or a `const` of this file"),
    },
    {
      form: "a function's result",
      source: ["", "kyselyTypePlugin(options());"],
      message: unread("The options are not an object literal or a `const` of this file"),
    },
    {
      form: "an imported spread",
      source: [
        'import { shared } from "./options";',
        'kyselyTypePlugin({ distPath: "./db.ts", ...shared });',
      ],
      message: unread("The options have a spread or computed key"),
    },
    {
      form: "a computed key",
      source: ['const option = "temporal";', "kyselyTypePlugin({ [option]: true });"],
      message: unread("The options have a spread or computed key"),
    },
    {
      form: "a spread of a parameter named like a constant",
      source: [
        'const shared = { distPath: "./db.ts" };',
        "export const make = (shared) => kyselyTypePlugin({ ...shared });",
      ],
      message: unread("The options have a spread or computed key"),
    },
    {
      form: "a constant with a type annotation",
      source: ['const options: Options = { distPath: "./db.ts" };', "kyselyTypePlugin(options);"],
      message: typed,
    },
    {
      form: "a constant with satisfies",
      source: [
        'const options = { distPath: "./db.ts" } satisfies { distPath: string };',
        "kyselyTypePlugin(options);",
      ],
      message: typed,
    },
    {
      form: "a constant with as const satisfies",
      source: [
        'const options = ({ distPath: "./db.ts" }) as const satisfies { distPath: string };',
        "kyselyTypePlugin(options);",
      ],
      message: typed,
    },
    {
      form: "the function as a value",
      source: ["", "export const factories = { kyselyTypePlugin };"],
      message:
        "`kyselyTypePlugin` is used here without being called, so the codemod does not follow it. v3 changes the default of its `temporal` option to `true`: where a call leaves the option out, set `temporal: false` to keep the `Date` and string columns.",
    },
  ])("reports $form", async ({ source, message }) => {
    expect(await reviewThroughRunner(ID, lines(IMPORT, ...source))).toEqual({
      transformed: null,
      findings: [{ file: "tailor.config.ts", line: 3, message, excerpt: expect.any(String) }],
    });
  });

  test.each([
    [
      "an arrow function's parameter",
      "export const make = (options) => kyselyTypePlugin(options);",
    ],
    ["a function's parameter", "function make(options) { return kyselyTypePlugin(options); }"],
    [
      "a function expression's name",
      "export const make = function options() { return kyselyTypePlugin(options); };",
    ],
    ["a generator's parameter", "function* make(options) { yield kyselyTypePlugin(options); }"],
    [
      "a generator expression's parameter",
      "export const make = function* (options) { yield kyselyTypePlugin(options); };",
    ],
    ["a method's parameter", "class A { make(options) { return kyselyTypePlugin(options); } }"],
    ["a block's constant", "{ const options = load(); kyselyTypePlugin(options); }"],
    [
      "a switch case's constant",
      "switch (kind) { case 1: const options = load(); kyselyTypePlugin(options); }",
    ],
    ["a loop's counter", "for (let options = load(); ;) kyselyTypePlugin(options);"],
    ["a loop's element", "for (const options of all) kyselyTypePlugin(options);"],
    ["a caught value", "try { load(); } catch (options) { kyselyTypePlugin(options); }"],
  ])("leaves a constant whose name %s hides, and reports the call", async (_, use) => {
    const constant = 'const options = { distPath: "./db.ts" };';
    expect(await reviewThroughRunner(ID, lines(IMPORT, constant, use))).toEqual({
      transformed: null,
      findings: [
        {
          file: "tailor.config.ts",
          line: 3,
          message: unread("The options are not an object literal or a `const` of this file"),
          excerpt: "kyselyTypePlugin(options)",
        },
      ],
    });
  });

  test("migrates the generator of a 1.x project in one upgrade", async () => {
    const ids = ["v2/define-generators-to-plugins", ID];
    expect(
      getApplicableCodemods("1.10.0", "3.0.0")
        .map((codemod) => codemod.id)
        .filter((id) => ids.includes(id)),
    ).toEqual(ids);
    const project = createProject({
      "tailor.config.ts": lines(
        'import { defineGenerators } from "@tailor-platform/sdk";',
        'export const generators = defineGenerators(["@tailor-platform/kysely-type", { distPath: "./db.ts" }]);',
      ),
    });

    await runCodemods(ids.map(runnableCodemod), project.dir, false);

    expect(project.read("tailor.config.ts")).toContain(
      'definePlugins(kyselyTypePlugin({ temporal: false, distPath: "./db.ts" }))',
    );
  });
});
