import * as fs from "node:fs";
import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { describe, expect, test } from "vitest";
import unwrapAuthInvoker from "../codemods/v2/auth-invoker-unwrap/scripts/transform";
import migrateGenerators from "../codemods/v2/define-generators-to-plugins/scripts/transform";
import normalizePluginExport from "../codemods/v2/plugin-export-name-normalize/scripts/transform";
import unifyPrincipal from "../codemods/v2/principal-unify/scripts/transform";
import renameBin from "../codemods/v2/rename-bin/scripts/transform";
import optInRuntimeGlobals from "../codemods/v2/runtime-globals-opt-in/scripts/transform";
import { createProject, runOnProject } from "./test-helpers/project";
import { countChildNodes } from "./test-helpers/sg-node";
import type { TransformFn } from "./runner";

const CODEMODS_DIR = path.resolve(__dirname, "../codemods");

interface FixtureCase {
  caseName: string;
  caseDir: string;
  inputFile: string;
  expectedFile: string | null;
}

async function discoverCases(codemodPath: string): Promise<FixtureCase[]> {
  const testsDir = path.join(CODEMODS_DIR, codemodPath, "tests");
  const entries = await fs.promises.readdir(testsDir, { withFileTypes: true });
  const cases: FixtureCase[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const caseDir = path.join(testsDir, entry.name);
    const files = await fs.promises.readdir(caseDir);
    const inputFile = files.find((f) => f.startsWith("input."));
    const expectedFile = files.find((f) => f.startsWith("expected."));
    if (!inputFile) {
      throw new Error(`No input.* file found in fixture ${caseDir}`);
    }
    cases.push({
      caseName: entry.name,
      caseDir,
      inputFile,
      expectedFile: expectedFile ?? null,
    });
  }

  return cases.toSorted((a, b) => a.caseName.localeCompare(b.caseName));
}

async function runFixtureCases(codemodPath: string): Promise<void> {
  const scriptPath = path.join(CODEMODS_DIR, codemodPath, "scripts/transform.ts");
  const mod = await import(scriptPath);
  const transform = mod.default as TransformFn;

  const cases = await discoverCases(codemodPath);
  expect(cases.length, `expected at least one fixture under ${codemodPath}/tests`).toBeGreaterThan(
    0,
  );

  for (const c of cases) {
    const inputPath = path.join(c.caseDir, c.inputFile);
    const input = await fs.promises.readFile(inputPath, "utf-8");
    // These fixtures model config modules, even though their source is stored as input.ts.
    const transformPath = [
      "v2/define-generators-to-plugins",
      "v2/plugin-export-name-normalize",
    ].includes(codemodPath)
      ? path.join(c.caseDir, "tailor.config.ts")
      : inputPath;
    const result = await transform(input, transformPath, c.caseDir);
    const expected = c.expectedFile
      ? await fs.promises.readFile(path.join(c.caseDir, c.expectedFile), "utf-8")
      : null;
    expect(result).toBe(expected);
  }
}

describe("codemod transforms", () => {
  test.each([
    ["consumer.ts", "plugins as generator"],
    ["tailor.config.mts", "plugins"],
  ])("preserves the appropriate public export in %s", (fileName, exportSpecifier) => {
    const dir = tempDirForTest("plugin-local-reexport-");
    fs.writeFileSync(
      path.join(dir, "tailor.config.ts"),
      'import { definePlugins } from "@tailor-platform/sdk"; export const generator = definePlugins();',
    );
    const source = 'import { generator } from "./tailor.config.ts"; export { generator };';
    expect(normalizePluginExport(source, path.join(dir, fileName))).toBe(
      `import { plugins } from "./tailor.config.ts"; export { ${exportSpecifier} };`,
    );
  });

  test("adds the canonical plugin import beside an existing aliased import", () => {
    const source = `import { defineGenerators } from "@tailor-platform/sdk";
import { kyselyTypePlugin as makeKyselyTypePlugin } from "@tailor-platform/sdk/plugin/kysely-type";
export const generators = defineGenerators(["@tailor-platform/kysely-type", {}]);`;
    const result = migrateGenerators(source, "/project/tailor.config.ts");
    expect(result).toContain(
      'import { kyselyTypePlugin } from "@tailor-platform/sdk/plugin/kysely-type";',
    );
    expect(result).toContain("import { kyselyTypePlugin as makeKyselyTypePlugin }");
    expect(result).toContain("export const plugins = definePlugins(kyselyTypePlugin({}));");
  });

  test.each([
    'import { kyselyTypePlugin } from "./helper";',
    "const kyselyTypePlugin = () => [];",
    "function helper(kyselyTypePlugin) { return kyselyTypePlugin(); }",
  ])("preserves conflicting generated plugin bindings: %s", (binding) => {
    const source = `import { defineGenerators } from "@tailor-platform/sdk";
${binding}
export const generators = defineGenerators(["@tailor-platform/kysely-type", {}]);`;
    expect(migrateGenerators(source, "/project/tailor.config.ts")).toBeNull();
  });

  test("keeps a direct plugin factory binding beside an aliased plugin import", () => {
    const source = `import { defineGenerators, definePlugins as makePlugins } from "@tailor-platform/sdk";
export const generators = defineGenerators();`;
    expect(migrateGenerators(source, "/project/tailor.config.ts")).toBe(
      `import { definePlugins, definePlugins as makePlugins } from "@tailor-platform/sdk";
export const plugins = definePlugins();`,
    );
  });

  test("preserves a shadowed legacy factory", () => {
    const source = `import { defineGenerators } from "@tailor-platform/sdk";
export const generators = defineGenerators();
function read(defineGenerators) { return defineGenerators(); }`;
    expect(migrateGenerators(source, "/project/tailor.config.ts")).toBeNull();
  });

  test("preserves a conflicting plugin factory binding", () => {
    const source = `import { defineGenerators } from "@tailor-platform/sdk";
const definePlugins = () => [];
export const generators = defineGenerators();`;
    expect(migrateGenerators(source, "/project/tailor.config.ts")).toBeNull();
  });

  test("preserves legacy factories referenced indirectly", () => {
    const source = `import { defineGenerators } from "@tailor-platform/sdk";
const makeGenerators = defineGenerators;
export const generators = makeGenerators();`;
    expect(migrateGenerators(source, "/project/tailor.config.ts")).toBeNull();
  });

  test.each([
    ["normalize", normalizePluginExport, "definePlugins"],
    ["legacy", migrateGenerators, "defineGenerators"],
  ] as const)("preserves intrinsic JSX tag names during %s", (_name, transform, factory) => {
    const source = `import { ${factory} } from "@tailor-platform/sdk"; export const generators = ${factory}(); export const view = <generators><generators />{generators}</generators>;`;
    expect(transform(source, "/project/tailor.config.tsx")).toBe(
      'import { definePlugins } from "@tailor-platform/sdk"; export const plugins = definePlugins(); export const view = <generators><generators />{plugins}</generators>;',
    );
  });

  test("leaves aliased legacy factories intact for manual migration", () => {
    const source = `import { defineGenerators as makeGenerators } from "@tailor-platform/sdk";
export const generators = makeGenerators(["@tailor-platform/kysely-type", {}]);`;
    expect(migrateGenerators(source, "/project/tailor.config.ts")).toBeNull();
  });

  test("renames references inside JSX without rewriting expression syntax", () => {
    const dir = tempDirForTest("plugin-tsx-consumer-");
    fs.writeFileSync(
      path.join(dir, "tailor.config.ts"),
      'import { definePlugins } from "@tailor-platform/sdk"; export const generator = definePlugins();',
    );
    const source =
      'import { generator } from "./tailor.config"; export const view = <div>{generator}</div>;';
    expect(normalizePluginExport(source, path.join(dir, "consumer.tsx"))).toBe(
      'import { plugins } from "./tailor.config"; export const view = <div>{plugins}</div>;',
    );
  });

  test.each([
    ["normalize", normalizePluginExport, "definePlugins"],
    ["legacy", migrateGenerators, "defineGenerators"],
  ] as const)("preserves JSX expression syntax in %s configs", (_name, transform, factory) => {
    const source = `import { ${factory} } from "@tailor-platform/sdk"; export const generators = ${factory}(); export const view = <div>{generators}</div>;`;
    expect(transform(source, "/project/tailor.config.tsx")).toBe(
      'import { definePlugins } from "@tailor-platform/sdk"; export const plugins = definePlugins(); export const view = <div>{plugins}</div>;',
    );
  });

  test.each([
    "",
    "function definePlugins() { return []; }",
    'import { definePlugins } from "./other";',
  ])("preserves an unrelated definePlugins binding: %s", (binding) => {
    const source = `${binding} export const generators = definePlugins();`;
    expect(normalizePluginExport(source, "/project/tailor.config.ts")).toBeNull();
  });

  test.each([
    ["normalize", normalizePluginExport, "definePlugins"],
    ["legacy", migrateGenerators, "defineGenerators"],
  ] as const)("preserves helper exports during %s", (_name, transform, factory) => {
    const source = `import { ${factory} } from "@tailor-platform/sdk"; export const generators = ${factory}();`;
    const result = transform(source, "/project/helpers.ts") ?? source;
    expect(result).toContain("export const generators = definePlugins()");
  });

  describe.each([
    ["normalize", normalizePluginExport, "definePlugins"],
    ["legacy", migrateGenerators, "defineGenerators"],
  ] as const)("%s TypeScript binding safety", (_name, transform, factory) => {
    test.each([
      'export * as plugins from "./other";',
      "enum plugins { A }",
      "namespace plugins {}",
      'import plugins = require("./other");',
      "import plugins = Other.member;",
      "const f = function plugins() { return generators; };",
      "const c = class plugins {};",
      "function* plugins() {}",
      "const f = function* plugins() {};",
    ])("preserves a conflicting declaration: %s", (declaration) => {
      const source = `import { ${factory} } from "@tailor-platform/sdk"; ${declaration} export const generators = ${factory}();`;
      expect(transform(source)).toBeNull();
    });

    test.each(["generators", "plugins"])("preserves rest-parameter bindings: %s", (name) => {
      const source = `import { ${factory} } from "@tailor-platform/sdk"; export const generators = ${factory}(); function read(...${name}) { return generators; }`;
      expect(transform(source) ?? source).not.toContain("export const plugins");
    });

    test("preserves a shadowing enum binding", () => {
      const source = `import { ${factory} } from "@tailor-platform/sdk"; export const generators = ${factory}(); function f() { enum generators { A } return generators.A; }`;
      const output = transform(source) ?? source;
      expect(output).not.toContain("export const plugins");
      expect(output).toContain("enum generators");
    });
  });

  test("preserves an unrelated exported alias when renaming a local import", () => {
    const dir = tempDirForTest("plugin-exported-alias-");
    fs.writeFileSync(
      path.join(dir, "tailor.config.ts"),
      'import { definePlugins } from "@tailor-platform/sdk"; export const generator = definePlugins();',
    );
    const source =
      'import { generator } from "./tailor.config"; const other = 1; export { other as generator }; console.log(generator);';
    expect(normalizePluginExport(source, path.join(dir, "consumer.ts"))).toBe(
      'import { plugins } from "./tailor.config"; const other = 1; export { other as generator }; console.log(plugins);',
    );
  });

  test.each([
    ["normalize", normalizePluginExport, "definePlugins"],
    ["legacy", migrateGenerators, "defineGenerators"],
  ] as const)("preserves unrelated source re-exports during %s", (_name, transform, factory) => {
    const source = `import { ${factory} } from "@tailor-platform/sdk"; export const generators = ${factory}(); export { generators as legacy } from "./other";`;
    const result = transform(source);
    expect(result).toContain("export const plugins = definePlugins()");
    expect(result).toContain('export { generators as legacy } from "./other"');
  });

  test.each([
    'import { generators } from "./other/tailor.config";',
    'import { definePlugins } from "@tailor-platform/sdk"; export const generators = definePlugins();',
  ])("skips competing new local bindings: %s", (otherBinding) => {
    const dir = tempDirForTest("plugin-target-collision-");
    fs.mkdirSync(path.join(dir, "other"));
    fs.writeFileSync(
      path.join(dir, "tailor.config.ts"),
      'import { definePlugins } from "@tailor-platform/sdk"; export const generator = definePlugins();',
    );
    fs.writeFileSync(
      path.join(dir, "other/tailor.config.ts"),
      'import { definePlugins } from "@tailor-platform/sdk"; export const generators = definePlugins();',
    );
    const source = `import { generator } from "../tailor.config";\n${otherBinding.replace("./other/", "../other/")}`;
    expect(normalizePluginExport(source, path.join(dir, "combined/tailor.config.ts"))).toBeNull();
  });

  test("resolves an explicitly named config before other extensions", () => {
    const dir = tempDirForTest("plugin-explicit-config-");
    fs.writeFileSync(
      path.join(dir, "tailor.config.ts"),
      'import { definePlugins } from "@tailor-platform/sdk"; export const plugins = definePlugins();',
    );
    fs.writeFileSync(
      path.join(dir, "tailor.config.mts"),
      "export const generator = makeGenerator();",
    );
    const source = 'import { generator } from "./tailor.config.mts";';
    expect(normalizePluginExport(source, path.join(dir, "consumer.ts"))).toBeNull();
  });

  test.each(["mts", "cts", "mjs", "cjs"])(
    "does not substitute a .ts config for a missing explicit .%s module",
    (extension) => {
      const dir = tempDirForTest("plugin-missing-config-");
      fs.writeFileSync(
        path.join(dir, "tailor.config.ts"),
        'import { definePlugins } from "@tailor-platform/sdk"; export const generator = definePlugins();',
      );
      const source = `import { generator } from "./tailor.config.${extension}";`;
      expect(normalizePluginExport(source, path.join(dir, "consumer.ts"))).toBeNull();
    },
  );

  test.each([
    ["mjs", "mts"],
    ["cjs", "cts"],
  ])("resolves .%s imports to .%s sources", (emittedExtension, sourceExtension) => {
    const dir = tempDirForTest("plugin-emitted-config-");
    fs.writeFileSync(path.join(dir, "tailor.config.ts"), "export const generator = 1;");
    fs.writeFileSync(
      path.join(dir, `tailor.config.${sourceExtension}`),
      'import { definePlugins } from "@tailor-platform/sdk"; export const generator = definePlugins();',
    );
    const source = `import { generator } from "./tailor.config.${emittedExtension}";`;
    expect(normalizePluginExport(source, path.join(dir, "consumer.ts"))).toBe(
      `import { plugins } from "./tailor.config.${emittedExtension}";`,
    );
  });

  test("preserves an existing plugins import alias while renaming its remote name", () => {
    const dir = tempDirForTest("plugin-import-alias-");
    fs.writeFileSync(
      path.join(dir, "tailor.config.ts"),
      'import { definePlugins } from "@tailor-platform/sdk"; export const generator = definePlugins();',
    );
    const source = 'import { generator as plugins } from "./tailor.config"; console.log(plugins);';
    expect(normalizePluginExport(source, path.join(dir, "consumer.ts"))).toBe(
      'import { plugins as plugins } from "./tailor.config"; console.log(plugins);',
    );
  });

  test("preserves a plugin export already available through an exported alias", () => {
    const source =
      'import { definePlugins } from "@tailor-platform/sdk"; export const generators = definePlugins(); export { generators as plugins };';
    expect(normalizePluginExport(source)).toBeNull();
  });

  test("preserves an exported plugins alias when converting legacy generators", () => {
    const source =
      'import { defineGenerators } from "@tailor-platform/sdk"; export const generators = defineGenerators(); export { generators as plugins };';
    expect(migrateGenerators(source)).toBeNull();
  });

  test.each(["mts", "cts"])("renames imports from tailor.config.%s", (extension) => {
    const dir = tempDirForTest("plugin-export-extension-");
    fs.writeFileSync(
      path.join(dir, `tailor.config.${extension}`),
      'import { definePlugins } from "@tailor-platform/sdk"; export const generator = definePlugins();\n',
    );
    const source = `import { generator } from "./tailor.config.${extension}";\nconsole.log(generator);\n`;
    expect(normalizePluginExport(source, path.join(dir, `consumer.${extension}`))).toBe(
      `import { plugins } from "./tailor.config.${extension}";\nconsole.log(plugins);\n`,
    );
  });

  test.each([
    "export const generator = makeGenerator();",
    "export function generator() {}",
    "const unrelated = makeGenerator(); export { unrelated as generator };",
    'export { generator } from "./other";',
  ])("preserves unrelated config exports: %s", (unrelatedExport) => {
    const dir = tempDirForTest("plugin-export-unrelated-");
    fs.writeFileSync(
      path.join(dir, "tailor.config.ts"),
      `import { definePlugins } from "@tailor-platform/sdk"; export const plugins = definePlugins();\n${unrelatedExport}\n`,
    );
    const source = 'import { generator } from "./tailor.config";\nconsole.log(generator);\n';
    expect(normalizePluginExport(source, path.join(dir, "consumer.ts"))).toBeNull();
  });

  test("preserves imports when multiple legacy exports prevent config normalization", () => {
    const dir = tempDirForTest("plugin-export-normalize-");
    const config = `import { definePlugins } from "@tailor-platform/sdk";
export const generator = definePlugins();
export const generators = definePlugins();
`;
    const configPath = path.join(dir, "tailor.config.ts");
    fs.writeFileSync(configPath, config);
    expect(normalizePluginExport(config, configPath)).toBeNull();
    const consumer = `import { generator } from "./tailor.config";
console.log(generator);
`;
    expect(normalizePluginExport(consumer, path.join(dir, "consumer.ts"))).toBeNull();
  });

  test.each([
    { define: "defineGenerators", transform: migrateGenerators },
    { define: "definePlugins", transform: normalizePluginExport },
  ])("$define preserves remote names in unrelated aliased imports", ({ define, transform }) => {
    const source = `import { ${define} } from "@tailor-platform/sdk";
import { generators as unrelated } from "./other";
export const generators = ${define}();
console.log(generators, unrelated);
`;
    const expected = `import { definePlugins } from "@tailor-platform/sdk";
import { generators as unrelated } from "./other";
export const plugins = definePlugins();
console.log(plugins, unrelated);
`;
    expect(transform(source)).toBe(expected);
  });

  test.each([
    { define: "defineGenerators", transform: migrateGenerators },
    { define: "definePlugins", transform: normalizePluginExport },
  ])("$define preserves defaulted destructuring bindings", ({ define, transform }) => {
    const source = `import { ${define} } from "@tailor-platform/sdk";
export const generators = ${define}();
function read(value: { generators?: unknown[] }) {
  const { generators = [] } = value;
  return generators;
}
`;
    const expected = `import { definePlugins } from "@tailor-platform/sdk";
export const generators = definePlugins();
function read(value: { generators?: unknown[] }) {
  const { generators = [] } = value;
  return generators;
}
`;
    expect(transform(source) ?? source).toBe(expected);
  });

  test.each([
    { define: "defineGenerators", transform: migrateGenerators },
    { define: "definePlugins", transform: normalizePluginExport },
  ])("$define preserves references when plugins is a parameter", ({ define, transform }) => {
    const source = `import { ${define} } from "@tailor-platform/sdk";
export const generators = ${define}();
export function read(plugins: unknown) { return generators; }
`;
    expect(transform(source)).toBeNull();
  });

  test("v2/define-generators-to-plugins transforms correctly", async () => {
    await expect(runFixtureCases("v2/define-generators-to-plugins")).resolves.toBeUndefined();
  });

  test("v2/plugin-export-name-normalize transforms correctly", async () => {
    await expect(runFixtureCases("v2/plugin-export-name-normalize")).resolves.toBeUndefined();
  });

  test("v2/plugin-cli-import transforms correctly", async () => {
    await expect(runFixtureCases("v2/plugin-cli-import")).resolves.toBeUndefined();
  });

  test("v2/test-run-arg-input transforms correctly", async () => {
    await expect(runFixtureCases("v2/test-run-arg-input")).resolves.toBeUndefined();
  });

  test("v2/sdk-skills-shim transforms correctly", async () => {
    await expect(runFixtureCases("v2/sdk-skills-shim")).resolves.toBeUndefined();
  });

  test("v2/principal-unify transforms correctly", async () => {
    await expect(runFixtureCases("v2/principal-unify")).resolves.toBeUndefined();
  });

  test("v2/principal-unify removes an SDK import without touching blank lines elsewhere", () => {
    const rest = ["", "export const BODY = `first paragraph", "", "", "second paragraph`;", "", ""];
    const source = [
      'import { z } from "zod";',
      'import { unauthenticatedTailorUser } from "@tailor-platform/sdk";',
      ...rest,
      "export const fallback = unauthenticatedTailorUser;",
      "",
    ].join("\n");
    expect(unifyPrincipal(source)).toBe(
      ['import { z } from "zod";', ...rest, "export const fallback = null;", ""].join("\n"),
    );
  });

  test("v2/principal-unify leaves no blank lines where it removed the imports a file starts with", () => {
    const source = [
      'import { unauthenticatedTailorUser } from "@tailor-platform/sdk";',
      'import { unauthenticatedTailorUser as anonymous } from "@tailor-platform/sdk";',
      "",
      "export const users = [unauthenticatedTailorUser, anonymous];",
      "",
    ].join("\n");
    expect(unifyPrincipal(source)).toBe("export const users = [null, null];\n");
  });

  test("v2/erd-site-to-plugin transforms correctly", async () => {
    await expect(runFixtureCases("v2/erd-site-to-plugin")).resolves.toBeUndefined();
  });

  test("v2/auth-attributes-rename transforms correctly", async () => {
    await expect(runFixtureCases("v2/auth-attributes-rename")).resolves.toBeUndefined();
  });

  test("v2/apply-to-deploy transforms correctly", async () => {
    await expect(runFixtureCases("v2/apply-to-deploy")).resolves.toBeUndefined();
  });

  test("v2/cli-rename transforms correctly", async () => {
    await expect(runFixtureCases("v2/cli-rename")).resolves.toBeUndefined();
  });

  test("v2/env-var-rename transforms correctly", async () => {
    await expect(runFixtureCases("v2/env-var-rename")).resolves.toBeUndefined();
  });

  test("v2/auth-invoker-call-unwrap transforms correctly", async () => {
    await expect(runFixtureCases("v2/auth-invoker-call-unwrap")).resolves.toBeUndefined();
  });

  test("v2/auth-invoker-unwrap transforms correctly", async () => {
    await expect(runFixtureCases("v2/auth-invoker-unwrap")).resolves.toBeUndefined();
  });

  test("v2/auth-invoker-unwrap leaves a file it migrates nothing in unchanged", () => {
    const source = "// forwards authInvoker to the platform call\n\n\nexport const x = 1;\n";
    expect(unwrapAuthInvoker(source, "/project/src/x.ts")).toBeNull();
  });

  test("v2/auth-invoker-unwrap keeps the blank lines of the code it does not migrate", () => {
    const rest = [
      "",
      "const BODY = `first paragraph",
      "",
      "",
      "second paragraph`;",
      "",
      "",
      "export default createResolver({",
      '  name: "r",',
      "  body: () => BODY,",
    ];
    const source = [
      'import { auth } from "../tailor.config";',
      'import { createResolver } from "@tailor-platform/sdk";',
      ...rest,
      '  authInvoker: auth.invoker("kiosk"),',
      "});",
      "",
    ].join("\n");
    expect(unwrapAuthInvoker(source, "/project/src/r.ts")).toBe(
      [
        'import { createResolver } from "@tailor-platform/sdk";',
        ...rest,
        '  invoker: "kiosk",',
        "});",
        "",
      ].join("\n"),
    );
  });

  test("v2/auth-invoker-unwrap removes the spaces that follow an auth import it removes", () => {
    const resolver = (invoker: string) =>
      `export default createResolver({ name: "r", ${invoker} });\n`;
    const source = `import { auth } from "../tailor.config"; \n\n${resolver('authInvoker: auth.invoker("kiosk")')}`;
    expect(unwrapAuthInvoker(source, "/project/src/r.ts")).toBe(resolver('invoker: "kiosk"'));
  });

  test("v2/auth-invoker-call-unwrap leaves the output of v2/workflow-trigger-rename unchanged when run again", async () => {
    const codemods = ["v2/auth-invoker-call-unwrap", "v2/workflow-trigger-rename"];
    const body = (call: string) =>
      [
        "export async function kick() {",
        "  const text = `first paragraph",
        "",
        "",
        "second paragraph`;",
        `  await tailor.workflow.${call};`,
        "}",
        "",
      ].join("\n");
    const project = createProject({
      "src/kick.ts": body('triggerWorkflow("wf", { text }, { invoker: "kiosk" })'),
    });

    await runOnProject(codemods, project);
    const migrated = body('startWorkflow("wf", { text }, { authInvoker: "kiosk" })');
    expect(project.read("src/kick.ts")).toBe(migrated);

    const rerun = await runOnProject(codemods, project);
    expect(rerun.filesModified).toEqual([]);
    expect(project.read("src/kick.ts")).toBe(migrated);
  });

  test("v2/auth-connection-token-helper transforms correctly", async () => {
    await expect(runFixtureCases("v2/auth-connection-token-helper")).resolves.toBeUndefined();
  });

  test("v2/runtime-subpath-namespace transforms correctly", async () => {
    await expect(runFixtureCases("v2/runtime-subpath-namespace")).resolves.toBeUndefined();
  });

  test("v2/tailordb-namespace transforms correctly", async () => {
    await expect(runFixtureCases("v2/tailordb-namespace")).resolves.toBeUndefined();
  });

  test("v2/runtime-globals-opt-in transforms correctly", async () => {
    await expect(runFixtureCases("v2/runtime-globals-opt-in")).resolves.toBeUndefined();
  });

  test.each([
    ["a byte order mark", "\uFEFF"],
    ["a blank line", "\n"],
    ["a space", " "],
  ])(
    "v2/runtime-globals-opt-in adds the import to a file without imports that starts with %s",
    (_name, prefix) => {
      const body = (client: string) =>
        `export const client = new ${client}({ namespace: "default" });\n`;
      const migrated = optInRuntimeGlobals(
        `${prefix}${body("tailor.idp.Client")}`,
        "/project/src/users.ts",
      );
      expect(migrated).toBe(
        `import { idp } from "@tailor-platform/sdk/runtime";\n\n${body("idp.Client")}`,
      );
    },
  );

  test("v2/execute-script-arg transforms correctly", async () => {
    await expect(runFixtureCases("v2/execute-script-arg")).resolves.toBeUndefined();
  });

  test("v2/tailor-output-ignore-dir transforms correctly", async () => {
    await expect(runFixtureCases("v2/tailor-output-ignore-dir")).resolves.toBeUndefined();
  });

  test("v2/rename-bin transforms correctly", async () => {
    await expect(runFixtureCases("v2/rename-bin")).resolves.toBeUndefined();
  });

  test("v2/rename-bin rewrites a source command beside a long array in linear time", async () => {
    const visitedNodes = (count: number) =>
      countChildNodes(() => {
        const values = Array.from({ length: count }, (_, i) => `"value${i}"`).join(", ");
        const tail = `export const values = [${values}];\n`;
        expect(renameBin(`spawn("tailor-sdk", ["deploy"]);\n${tail}`, "commands.ts")).toBe(
          `spawn("tailor", ["deploy"]);\n${tail}`,
        );
      });

    expect(await visitedNodes(400)).toBeLessThan(3 * (await visitedNodes(200)));
  });

  test("v2/wait-point-rename transforms correctly", async () => {
    await expect(runFixtureCases("v2/wait-point-rename")).resolves.toBeUndefined();
  });

  test("v2/db-type-to-table transforms correctly", async () => {
    await expect(runFixtureCases("v2/db-type-to-table")).resolves.toBeUndefined();
  });

  test("v2/exec-job-function-rename transforms correctly", async () => {
    await expect(runFixtureCases("v2/exec-job-function-rename")).resolves.toBeUndefined();
  });

  test("v2/workflow-trigger-rename transforms correctly", async () => {
    await expect(runFixtureCases("v2/workflow-trigger-rename")).resolves.toBeUndefined();
  });

  test("v2/seed-exec-to-cli-plugin transforms correctly", async () => {
    await expect(runFixtureCases("v2/seed-exec-to-cli-plugin")).resolves.toBeUndefined();
  });

  test("v2/idp-publish-events-rename transforms correctly", async () => {
    await expect(runFixtureCases("v2/idp-publish-events-rename")).resolves.toBeUndefined();
  });

  test("v3/function-test-run-rename transforms correctly", async () => {
    await expect(runFixtureCases("v3/function-test-run-rename")).resolves.toBeUndefined();
  });

  test("v3/function-script-rename transforms correctly", async () => {
    await expect(runFixtureCases("v3/function-script-rename")).resolves.toBeUndefined();
  });

  test("v3/relation-toward-table transforms correctly", async () => {
    await expect(runFixtureCases("v3/relation-toward-table")).resolves.toBeUndefined();
  });

  test("v3/define-config-build-options transforms correctly", async () => {
    await expect(runFixtureCases("v3/define-config-build-options")).resolves.toBeUndefined();
  });

  test("v3/idp-array-to-single transforms correctly", async () => {
    await expect(runFixtureCases("v3/idp-array-to-single")).resolves.toBeUndefined();
  });

  test("v3/files-ignores-to-negation transforms correctly", async () => {
    await expect(runFixtureCases("v3/files-ignores-to-negation")).resolves.toBeUndefined();
  });

  test("v3/tailordb-namespace-loaded-rename transforms correctly", async () => {
    await expect(runFixtureCases("v3/tailordb-namespace-loaded-rename")).resolves.toBeUndefined();
  });

  test("v3/cli-apply-to-deploy transforms correctly", async () => {
    await expect(runFixtureCases("v3/cli-apply-to-deploy")).resolves.toBeUndefined();
  });

  test("v3/cli-option-names transforms correctly", async () => {
    await expect(runFixtureCases("v3/cli-option-names")).resolves.toBeUndefined();
  });
});
