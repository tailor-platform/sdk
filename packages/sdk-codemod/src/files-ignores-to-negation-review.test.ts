import { describe, expect, test } from "vitest";
import transform from "../codemods/v3/files-ignores-to-negation/scripts/transform";
import { reviewThroughRunner } from "./test-helpers/codemods";

const IMPORT = 'import { defineConfig } from "@tailor-platform/sdk";\n';

const lines = (...source: string[]) => `${source.join("\n")}\n`;

const review = (body: string) => reviewThroughRunner("v3/files-ignores-to-negation", IMPORT + body);

describe("ignores -> files negation migration review", () => {
  test.each([
    [
      "a literal config",
      'executor: { files: ["executors/**/*.ts"], ignores: ["**/x.ts"] },',
      'executor: { files: ["executors/**/*.ts", "!**/x.ts"] },',
    ],
    [
      "a template-literal negation already in files",
      "executor: { files: [`e/**/*.ts`, `!**/*.test.ts`] },",
      'executor: { files: [`e/**/*.ts`, `!**/*.test.ts`, "!**/*.spec.ts"] },',
    ],
    [
      "template-literal ignores",
      'executor: { files: ["e/**/*.ts"], ignores: [`**/x.ts`] },',
      'executor: { files: ["e/**/*.ts", `!**/x.ts`] },',
    ],
    [
      "template-literal ignores already negated in files",
      'executor: { files: ["e/**/*.ts", `!**/x.ts`], ignores: [`**/x.ts`] },',
      'executor: { files: ["e/**/*.ts", `!**/x.ts`] },',
    ],
    [
      "a namespace with a computed key",
      'db: { [shared]: { files: ["db/*.ts"] } },',
      'db: { [shared]: { files: ["db/*.ts", "!**/*.test.ts", "!**/*.spec.ts"] } },',
    ],
    [
      "a config ending in a `!` pattern",
      'executor: { files: ["e/**/*.ts", "!e/legacy.ts"] },',
      'executor: { files: ["e/**/*.ts", "!e/legacy.ts", "!**/*.test.ts", "!**/*.spec.ts"] },',
    ],
  ])("rewrites %s and reports nothing left to review", async (_name, service, rewritten) => {
    const { transformed, findings } = await review(
      `export default defineConfig({\n  ${service}\n});\n`,
    );

    expect(transformed).toContain(rewritten);
    expect(findings).toEqual([]);
  });

  const FILES = 'files: ["r/*.ts"]';
  const REWRITTEN = 'files: ["r/*.ts", "!**/*.test.ts", "!**/*.spec.ts"]';

  test.each([
    ["a service", `const executor = { ${FILES} };`, "executor"],
    ["the namespaces", `const resolvers = { main: { ${FILES} } };`, "resolver: resolvers"],
    ["a namespace", `const main = { ${FILES} };`, "db: { main }"],
    [
      "a typed namespace of namespaces in a constant",
      `const main: Main = { ${FILES} } satisfies Main;\nconst databases = { main };`,
      "db: databases",
    ],
  ])("rewrites %s held in a constant that only the config uses", async (_, constant, service) => {
    const { transformed, findings } = await review(
      `${constant}\nexport default defineConfig({ ${service} });\n`,
    );

    expect(transformed).toBe(
      `${IMPORT}${constant.replace(FILES, REWRITTEN)}\nexport default defineConfig({ ${service} });\n`,
    );
    expect(findings).toEqual([]);
  });

  test.each([
    ["is exported", `export const main = { ${FILES} };`, "db: { main }"],
    ["other code reads", `const main = { ${FILES} };\nconsole.log(main);`, "db: { main }"],
    ["two namespaces share", `const main = { ${FILES} };`, "db: { main, other: main }"],
  ])("leaves a constant that %s for review", async (_, constant, service) => {
    const { transformed, findings } = await review(
      `${constant}\nexport default defineConfig({ ${service} });\n`,
    );

    expect(transformed).toBeNull();
    expect(new Set(findings.map(({ message }) => message))).toEqual(
      new Set([expect.stringContaining("a `db` namespace is not written as an object literal")]),
    );
  });

  test("leaves a constant whose name a destructured parameter hides for review", async () => {
    const { transformed, findings } = await review(
      lines(
        `const executor = { ${FILES} };`,
        "export const build = ({ executor }) => defineConfig({ executor });",
      ),
    );

    expect(transformed).toBeNull();
    expect(findings.map(({ message }) => message)).toEqual([
      expect.stringContaining("`executor` is not an object literal"),
    ]);
  });

  test("leaves the result unchanged when run again on a migrated config", async () => {
    const { transformed } = await review(
      'export default defineConfig({\n  workflow: { files: ["workflows/**/*.ts"] },\n});\n',
    );

    expect(transform(transformed!, "tailor.config.ts")).toBeNull();
  });

  test("leaves the result unchanged when run again on a config with a test-file pattern", async () => {
    const { transformed } = await review(
      'export default defineConfig({\n  workflow: { files: ["w/*.ts", "w/*.test.ts"] },\n});\n',
    );

    expect(transformed).toContain(
      'files: ["w/*.ts", "!**/*.test.ts", "!**/*.spec.ts", "w/*.test.ts"]',
    );
    expect(transform(transformed!, "tailor.config.ts")).toBeNull();
  });

  test("does not insert a test-file exclusion that a `!` pattern after a test-file pattern writes", async () => {
    const { transformed, findings } = await review(
      'export default defineConfig({\n  workflow: { files: ["w/*.ts", "w/*.test.ts", "!**/*.test.ts", "!**/*.spec.ts"] },\n});\n',
    );

    expect(transformed).toBeNull();
    expect(findings).toEqual([]);
  });

  test("treats a template literal ending in .test.ts as a test-file pattern", async () => {
    const { transformed } = await review(
      "export default defineConfig({\n  workflow: { files: [`w/*.ts`, `${dir}/*.test.ts`] },\n});\n",
    );

    expect(transformed).toContain(
      'files: [`w/*.ts`, "!**/*.test.ts", "!**/*.spec.ts", `${dir}/*.test.ts`]',
    );
  });

  test("treats a template literal starting with ! as a negation", async () => {
    const { transformed } = await review(
      'export default defineConfig({\n  workflow: { files: ["w/*.ts", "w/*.test.ts", `!${dir}/x.ts`] },\n});\n',
    );

    expect(transformed).toContain(
      'files: ["w/*.ts", "!**/*.test.ts", "!**/*.spec.ts", "w/*.test.ts", `!${dir}/x.ts`]',
    );
  });

  test.each([
    ["a test-file pattern", '"e2e/*.test.ts", "src/*.ts"'],
    [
      "a test-file pattern with its own `!` pattern",
      '"e2e/*.test.ts", "!e2e/skip.test.ts", "ex/*.ts"',
    ],
    ["a test-file template literal", '`${dir}/*.spec.ts`, "ex/*.ts"'],
    ["an absolute test-file pattern", '"/repo/app/e2e/*.test.ts", "src/*.ts"'],
    ["a test-file pattern outside the config directory", '"../shared/**/*.test.ts", "src/**/*.ts"'],
  ])(
    "inserts the test-file exclusion but flags %s before another pattern",
    async (_name, elements) => {
      const { transformed, findings } = await review(
        `export default defineConfig({\n  executor: { files: [${elements}] },\n});\n`,
      );

      expect(transformed).toContain(`files: [${elements}, "!**/*.test.ts", "!**/*.spec.ts"]`);
      expect(findings).toEqual([
        expect.objectContaining({
          line: 3,
          message: expect.stringContaining("before another pattern"),
        }),
      ]);
    },
  );

  test.each([
    [
      "outside the config directory after another pattern",
      '"src/**/*.ts", "../shared/**/*.test.ts"',
      '"src/**/*.ts", "!**/*.test.ts", "!**/*.spec.ts", "../shared/**/*.test.ts"',
    ],
    [
      "whose exclusion the config already has",
      '"e2e/*.test.ts", "src/**/*.ts", "!**/*.test.ts"',
      '"e2e/*.test.ts", "src/**/*.ts", "!**/*.test.ts", "!**/*.spec.ts"',
    ],
  ])(
    "does not flag a test-file pattern %s, which no inserted pattern excludes",
    async (_name, elements, expected) => {
      const { transformed, findings } = await review(
        `export default defineConfig({\n  executor: { files: [${elements}] },\n});\n`,
      );

      expect(transformed).toContain(`files: [${expected}]`);
      expect(findings).toEqual([]);
    },
  );

  test.each([
    [
      "a config passed as a variable",
      'const config = { executor: { files: ["e/**/*.ts"], ignores: [] } };\nexport default defineConfig(config);\n',
      "not an object literal",
    ],
    [
      "a config composed with a spread",
      "export default defineConfig({\n  ...base,\n});\n",
      "spread or computed key",
    ],
    [
      "a service passed as a variable",
      "export default defineConfig({\n  executor,\n});\n",
      "`executor` is not an object literal",
    ],
    [
      "a namespace config passed as a variable",
      "export default defineConfig({\n  db: { main: mainDb },\n});\n",
      "a `db` namespace is not written as an object literal",
    ],
    [
      "a namespace config with a computed key passed as a variable",
      "export default defineConfig({\n  db: { [shared]: sharedDb },\n});\n",
      "a `db` namespace is not written as an object literal",
    ],
    [
      "a service config composed with a spread",
      "export default defineConfig({\n  workflow: { ...workflowFiles },\n});\n",
      "workflow has a spread or computed key",
    ],
    [
      "files built outside the array literal",
      "export default defineConfig({\n  executor: { files: executorFiles, ignores: [] },\n});\n",
      "executor.files is not an array literal",
    ],
    [
      "ignores built from a variable",
      'export default defineConfig({\n  resolver: { main: { files: ["r/**/*.ts"], ignores: shared } },\n});\n',
      "resolver.main.ignores is not an array of string literals",
    ],
    [
      "ignores with a non-literal element",
      'export default defineConfig({\n  executor: { files: ["e/**/*.ts"], ignores: [`${dir}/*.ts`] },\n});\n',
      "executor.ignores is not an array of string literals",
    ],
  ])("leaves %s unchanged and flags it for review", async (_name, body, reason) => {
    const { transformed, findings } = await review(body);

    expect(transformed).toBeNull();
    expect(findings).toEqual([
      expect.objectContaining({ message: expect.stringContaining(reason) }),
    ]);
  });

  test.each([
    ["a pattern above the config directory", '"../shared/executors/**/*.ts"'],
    ["a pattern whose `..` leads above the config directory", '"src/../../shared/**/*.ts"'],
    ["a pattern above the config directory with backslashes", '"..\\\\shared\\\\**\\\\*.ts"'],
    ["an absolute pattern", '"/repo/shared/executors/**/*.ts"'],
    ["a pattern built from a variable", "sharedExecutors"],
    ["a template-literal pattern above the config directory", "`../shared/*.ts`"],
    ["a template-literal pattern with a substitution", "`${dir}/*.ts`"],
  ])(
    "appends the test-file exclusion but flags %s, which it may not cover",
    async (_name, element) => {
      const { transformed, findings } = await review(
        `export default defineConfig({\n  executor: { files: [${element}] },\n});\n`,
      );

      expect(transformed).toContain(`files: [${element}, "!**/*.test.ts", "!**/*.spec.ts"]`);
      expect(findings).toEqual([
        expect.objectContaining({
          message: expect.stringContaining("can match files outside this config's directory"),
        }),
      ]);
    },
  );

  test.each([
    ["a pattern whose `..` stays inside the config directory", '"src/../executors/**/*.ts"'],
    ["a `!` pattern whose `..` leads above it", '"executors/**/*.ts", "!src/../../shared/x.ts"'],
    ["a template-literal pattern inside the config directory", "`executors/**/*.ts`"],
    ["a `!` template literal with a substitution", '"executors/**/*.ts", `!${dir}/x.ts`'],
  ])("does not flag %s", async (_name, elements) => {
    const { findings } = await review(
      `export default defineConfig({\n  executor: { files: [${elements}] },\n});\n`,
    );

    expect(findings).toEqual([]);
  });

  test("labels a computed namespace key by its source text", async () => {
    const { findings } = await review(
      'export default defineConfig({\n  db: { [shared]: { files: ["../db/*.ts"] } },\n});\n',
    );

    expect(findings).toEqual([
      expect.objectContaining({
        message: expect.stringContaining(
          "db[shared].files can match files outside this config's directory",
        ),
      }),
    ]);
  });

  test.each([
    ["`ignores: []`", 'files: ["e2e/*.test.ts", "src/*.ts"], ignores: []'],
    ["`ignores`", 'files: ["e2e/*.test.ts", "src/*.ts"], ignores: ["**/x.ts"]'],
    [
      "`ignores` and a pattern outside the config directory",
      'files: ["../shared/**/*.ts"], ignores: ["**/x.ts"]',
    ],
  ])("does not flag a service with %s", async (_name, service) => {
    const { findings } = await review(
      `export default defineConfig({\n  executor: { ${service} },\n});\n`,
    );

    expect(findings).toEqual([]);
  });
});
