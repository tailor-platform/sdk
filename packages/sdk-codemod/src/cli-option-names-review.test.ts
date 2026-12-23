import * as fs from "node:fs";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { describe, expect, test } from "vitest";
import { runCodemods } from "./runner";
import { reviewThroughRunner, runnableCodemod } from "./test-helpers/codemods";

const IMPORT = 'import { deploy, type DeployOptions } from "@tailor-platform/sdk/cli";\n';

const review = (body: string) =>
  reviewThroughRunner("v3/cli-option-names", IMPORT + body, "scripts/release.ts");

const HOW =
  "write `confirm: () => true` for `yes: true`, delete `yes: false`, and write `validate: !X` and `cache: !X` for `noValidate: X` and `noCache: X`";

const REMOVED =
  "`yes`, `noValidate`, and `noCache` are removed in v3, and v3 reads a `configPath` string as one path";

const UNSEEN_HOW = `${HOW}, and turn a \`configPath\` string that lists configs separated by commas into an array of the paths`;

const CONFIG_PATH_BUILT =
  "v3 reads a `configPath` string as one path, and this `configPath` builds a string with a comma, so it was left as it is: pass the configs it lists as an array, one path per element.";

describe("deploy() yes / noValidate / noCache migration review", () => {
  test("rewrites literal options and a configPath that lists configs, and reports nothing left to review", async () => {
    const { transformed, findings } = await review(
      'await deploy({ configPath: "a/tailor.config.ts, b/tailor.config.ts", yes: true, noValidate: true, noCache: skipCache });\n',
    );

    expect(transformed).toBe(
      `${IMPORT}await deploy({ configPath: ["a/tailor.config.ts", "b/tailor.config.ts"], confirm: () => true, validate: false, cache: !skipCache });\n`,
    );
    expect(findings).toEqual([]);
  });

  test("reports a yes not written as true or false at its line", async () => {
    const { transformed, findings } = await review(
      "await deploy({\n  noCache: true,\n  yes: flag,\n});\n",
    );

    expect(transformed).toBe(`${IMPORT}await deploy({\n  cache: false,\n  yes: flag,\n});\n`);
    expect(findings).toEqual([
      {
        file: "scripts/release.ts",
        line: 4,
        message:
          "`yes` is removed in v3 in favor of `confirm`, and this `yes` is not written as `true` or `false`, so it was left as it is: pass `confirm: () => true` where its value is true, and leave both out where it is false.",
        excerpt: "yes: flag",
      },
    ]);
  });

  test.each([
    ["a shorthand yes", "await deploy({ yes });\n", "this `yes` is not written"],
    [
      "yes: true next to confirm",
      "await deploy({ yes: true, confirm: () => false });\n",
      "in favor of `confirm`, which this object also sets",
    ],
    [
      "noCache next to cache",
      "await deploy({ noCache: true, cache: true });\n",
      "in favor of `cache`, which this object also sets",
    ],
    [
      "noValidate defined as a method",
      "await deploy({ noValidate() { return true; } });\n",
      "defines it as a method or accessor",
    ],
    [
      "a spread of options from elsewhere",
      "await deploy({ ...shared, noCache: true });\n",
      `This options object has a spread or a computed key, which may set \`yes\`, \`noValidate\`, \`noCache\`, or \`configPath\`, so its \`yes\`, \`noValidate\`, and \`noCache\` were left as they are; ${REMOVED}: where it sets them, ${UNSEEN_HOW}.`,
    ],
    [
      "a computed key",
      "await deploy({ [key]: true, noCache: true });\n",
      "spread or a computed key",
    ],
    [
      "options passed as a variable from elsewhere",
      "await deploy(shared);\n",
      `This call passes options the codemod cannot see; ${REMOVED}: where the options set them, ${UNSEEN_HOW}.`,
    ],
    [
      "a re-export of deploy",
      'export { deploy as run } from "@tailor-platform/sdk/cli";\n',
      `does not follow calls through a re-export; ${REMOVED}: where the modules importing it pass them, ${UNSEEN_HOW}.`,
    ],
    [
      "a re-export of the whole module",
      'export * from "@tailor-platform/sdk/cli";\n',
      "does not follow calls through a re-export",
    ],
    [
      "a re-export of the module as a namespace",
      'export * as cli from "@tailor-platform/sdk/cli";\n',
      "does not follow calls through a re-export",
    ],
    [
      "deploy held in a variable",
      "const run = deploy;\nawait run({ yes: true });\n",
      "other than by calling it",
    ],
    [
      "deploy called through call()",
      "await deploy.call(null, { yes: true });\n",
      "other than by calling it",
    ],
    [
      "deploy passed to a function",
      "wrap(deploy);\n",
      `other than by calling it, so the codemod cannot see the options of the calls it reaches; ${REMOVED}: where they pass them, ${UNSEEN_HOW}.`,
    ],
    ["deploy in a shorthand property", "register({ deploy });\n", "other than by calling it"],
    ["deploy exported", "export { deploy };\n", "other than by calling it"],
    [
      "a configPath template literal with a comma beside its substitutions",
      "await deploy({ configPath: `${root}/a/tailor.config.ts,${root}/b/tailor.config.ts` });\n",
      CONFIG_PATH_BUILT,
    ],
    [
      "a configPath concatenation with a comma literal",
      'await deploy({ configPath: first + "," + (second + ",") });\n',
      CONFIG_PATH_BUILT,
    ],
    [
      "a configPath concatenation with a comma only in its left operand",
      'await deploy({ configPath: "a/tailor.config.ts," + second });\n',
      CONFIG_PATH_BUILT,
    ],
    [
      "a configPath concatenation with a template literal holding a comma",
      "await deploy({ configPath: root + `/a/tailor.config.ts,${root}/b/tailor.config.ts` });\n",
      CONFIG_PATH_BUILT,
    ],
    [
      "a configPath template literal with a comma in an object spread into the options",
      "const base = { configPath: `${root}/a.ts,${root}/b.ts` };\nawait deploy({ ...base });\n",
      CONFIG_PATH_BUILT,
    ],
  ])("leaves %s unchanged and reports it", async (_name, body, message) => {
    const { transformed, findings } = await review(body);

    expect(transformed).toBeNull();
    expect(findings).toEqual([
      expect.objectContaining({ line: 2, message: expect.stringContaining(message) }),
    ]);
  });

  test.each([
    [
      "reads an option from it",
      "const options: DeployOptions = { noValidate: true };\nif (options.noValidate) skip();\n",
    ],
    [
      "passes it to another function",
      "const options = { yes: true };\nawait deploy(options);\nrecord(options);\n",
    ],
    [
      "spreads it into another object",
      "const options: DeployOptions = { noCache: true };\nawait deploy({ ...options, dryRun: true });\n",
    ],
  ])("leaves the options of a variable the file %s and reports them", async (_name, body) => {
    const { transformed, findings } = await review(body);

    expect(transformed).toBeNull();
    expect(findings).toContainEqual(
      expect.objectContaining({
        line: 2,
        message: expect.stringContaining(
          "`options` holds these options and this file also uses it in another way",
        ),
      }),
    );
  });

  test.each([
    ["writes an option to through a subscript", 'base["noCache"] = true;\n'],
    ["passes to Object.assign()", "Object.assign(base, { noCache: true });\n"],
    ["passes to another function", "configure(base);\n"],
    ["writes an option to", "base.noCache = true;\n"],
    ["passes in a shorthand property", "register({ base });\n"],
  ])(
    "leaves options that spread an object the file also %s, and reports them",
    async (_name, use) => {
      const { transformed, findings } = await review(
        `const base = { dryRun: true };\n${use}await deploy({ ...base, noValidate: true });\n`,
      );

      expect(transformed).toBeNull();
      expect(findings).toEqual([
        expect.objectContaining({
          line: 4,
          message: expect.stringContaining("This options object has a spread or a computed key"),
        }),
      ]);
    },
  );

  test("leaves options that spread an object setting a deprecated name, and reports them", async () => {
    const { transformed, findings } = await review(
      "const base = { noCache: true };\nawait deploy({ ...base, noValidate: true });\n",
    );

    expect(transformed).toBeNull();
    expect(findings).toEqual([
      expect.objectContaining({
        line: 3,
        message: expect.stringContaining("This options object has a spread or a computed key"),
      }),
    ]);
  });

  test("leaves options that spread an exported object, and reports them", async () => {
    const { transformed, findings } = await review(
      "export const base = { dryRun: true };\nawait deploy({ ...base, noValidate: true });\n",
    );

    expect(transformed).toBeNull();
    expect(findings).toEqual([
      expect.objectContaining({
        line: 3,
        message: expect.stringContaining("This options object has a spread or a computed key"),
      }),
    ]);
  });

  test.each([
    [
      "an exported const",
      "export const options: DeployOptions = { noCache: true };\n",
      "export const options: DeployOptions = { cache: false };\n",
      "`options`",
    ],
    [
      "a const named in an export list",
      "const options = { noCache: true };\nawait deploy(options);\nexport { options };\n",
      "const options = { cache: false };\nawait deploy(options);\nexport { options };\n",
      "`options`",
    ],
    [
      "a const exported as default",
      "const options = { noCache: true } satisfies DeployOptions;\nexport default options;\n",
      "const options = { cache: false } satisfies DeployOptions;\nexport default options;\n",
      "`options`",
    ],
    [
      "an object exported as default",
      "export default { noCache: true } satisfies DeployOptions;\n",
      "export default { cache: false } satisfies DeployOptions;\n",
      "This object",
    ],
    [
      "an object an exported const holds",
      "const settings = { release: { noCache: true } satisfies DeployOptions };\nexport { settings };\n",
      "const settings = { release: { cache: false } satisfies DeployOptions };\nexport { settings };\n",
      "This object",
    ],
  ])(
    "rewrites %s and reports it for the modules that read it",
    async (_name, body, rewritten, subject) => {
      const { transformed, findings } = await review(body);

      expect(transformed).toBe(`${IMPORT}${rewritten}`);
      expect(findings).toEqual([
        expect.objectContaining({
          line: 2,
          message: expect.stringContaining(`${subject} is exported, and this codemod rewrote`),
        }),
      ]);
    },
  );

  test.each([
    [
      "that spread an object the file also reads the type of",
      "const base = { dryRun: true };\ntype Base = typeof base;\nawait deploy({ ...base, noValidate: true });\n",
      "const base = { dryRun: true };\ntype Base = typeof base;\nawait deploy({ ...base, validate: false });\n",
    ],
    [
      "that an exported function spreads an object into",
      "export async function main() {\n  const base = { dryRun: true };\n  await deploy({ ...base, noValidate: true });\n}\n",
      "export async function main() {\n  const base = { dryRun: true };\n  await deploy({ ...base, validate: false });\n}\n",
    ],
    [
      "of a const an exported function passes",
      "export default async function () {\n  const options = { noCache: true };\n  await deploy(options);\n}\n",
      "export default async function () {\n  const options = { cache: false };\n  await deploy(options);\n}\n",
    ],
    [
      "of a const passed through a non-null assertion",
      "const options = { noCache: true };\nawait deploy(options!);\n",
      "const options = { cache: false };\nawait deploy(options!);\n",
    ],
    [
      "of a const passed through an angle-bracket assertion",
      "const options = { noCache: true };\nawait deploy(<DeployOptions>options);\n",
      "const options = { cache: false };\nawait deploy(<DeployOptions>options);\n",
    ],
  ])("rewrites options %s, and reports nothing", async (_name, body, rewritten) => {
    expect(await review(body)).toEqual({ transformed: `${IMPORT}${rewritten}`, findings: [] });
  });

  test("rewrites a variable the file reads other options from", async () => {
    const { transformed, findings } = await review(
      "const options: DeployOptions = { yes: true, workspaceId };\nawait deploy(options);\nconsole.log(options.workspaceId);\n",
    );

    expect(transformed).toContain(
      "const options: DeployOptions = { confirm: () => true, workspaceId };",
    );
    expect(findings).toEqual([]);
  });

  test.each([
    ["held in a variable", "await deploy({ configPath: paths });\n"],
    ["returned by a call", 'await deploy({ configPath: paths.join(",") });\n'],
    ["concatenated without a comma", 'await deploy({ configPath: root + "/tailor.config.ts" });\n'],
    [
      "in a template literal whose substitution holds the comma",
      'await deploy({ configPath: `${paths.join(",")}` });\n',
    ],
    [
      "in a template literal without a comma",
      "await deploy({ configPath: `${root}/tailor.config.ts` });\n",
    ],
    ["written as one path", 'await deploy({ configPath: "tailor.config.ts" });\n'],
    [
      "written as an array",
      'await deploy({ configPath: ["a/tailor.config.ts", "b/tailor.config.ts"] });\n',
    ],
    ["written as a shorthand property", "await deploy({ configPath });\n"],
    [
      "passed to a function other than deploy()",
      'await build({ configPath: "a/tailor.config.ts,b/tailor.config.ts" });\n',
    ],
  ])("leaves a configPath %s unchanged and reports nothing", async (_name, body) => {
    expect(await review(body)).toEqual({ transformed: null, findings: [] });
  });

  test.each([
    [
      "reads configPath from",
      "console.log(options.configPath);\n",
      'const options = { configPath: "a.ts,b.ts", cache: false };\nawait deploy(options);\nconsole.log(options.configPath);\n',
    ],
    ["passes to another function", "record(options);\n", null],
  ])(
    "leaves the configPath of a variable the file %s, and reports it",
    async (_name, use, rewritten) => {
      const { transformed, findings } = await review(
        `const options = { configPath: "a.ts,b.ts", noCache: true };\nawait deploy(options);\n${use}`,
      );

      expect(transformed).toBe(rewritten && `${IMPORT}${rewritten}`);
      expect(findings).toContainEqual({
        file: "scripts/release.ts",
        line: 2,
        message:
          "`options` holds these options and this file also uses it in another way, so its `configPath` was left as it is; v3 reads a `configPath` string as one path: pass the configs it lists as an array, one path per element, and update the code that reads `configPath` from `options`.",
        excerpt: 'configPath: "a.ts,b.ts"',
      });
    },
  );

  test("rewrites the configPath of an exported object and reports it for the modules that read it", async () => {
    const { transformed, findings } = await review(
      'export const options: DeployOptions = { noCache: true, configPath: "a.ts,b.ts" };\n',
    );

    expect(transformed).toBe(
      `${IMPORT}export const options: DeployOptions = { cache: false, configPath: ["a.ts", "b.ts"] };\n`,
    );
    expect(findings).toEqual([
      expect.objectContaining({
        line: 2,
        message:
          "`options` is exported, and this codemod rewrote its `configPath` from a string listing configs separated by commas to an array: update the modules that read `configPath` from it as a string.",
      }),
      expect.objectContaining({
        line: 2,
        message: expect.stringContaining(
          "`options` is exported, and this codemod rewrote its `yes`",
        ),
      }),
    ]);
  });

  test.each([
    [
      "an object spread into the options whose other keys the file reads",
      'const base = { workspaceId: "ws", configPath: "a.ts,b.ts" };\nawait deploy({ ...base, noValidate: true });\nawait deploy({ ...base });\nconsole.log(base.workspaceId);\n',
      'const base = { workspaceId: "ws", configPath: ["a.ts", "b.ts"] };\nawait deploy({ ...base, validate: false });\nawait deploy({ ...base });\nconsole.log(base.workspaceId);\n',
    ],
    [
      "typed options the file also spreads",
      'const options: DeployOptions = { configPath: "a.ts,b.ts" };\nawait deploy({ ...options, dryRun: true });\n',
      'const options: DeployOptions = { configPath: ["a.ts", "b.ts"] };\nawait deploy({ ...options, dryRun: true });\n',
    ],
  ])("rewrites the configPath of %s, and reports nothing", async (_name, body, rewritten) => {
    expect(await review(body)).toEqual({ transformed: `${IMPORT}${rewritten}`, findings: [] });
  });

  test.each([
    ["exports", 'export const base = { configPath: "a.ts,b.ts" };\nawait deploy({ ...base });\n'],
    [
      "reads configPath from",
      'const base = { configPath: "a.ts,b.ts" };\nawait deploy({ ...base });\nconsole.log(base.configPath);\n',
    ],
    [
      "passes to another function",
      'const base = { configPath: "a.ts,b.ts" };\nawait deploy({ ...base });\nrecord(base);\n',
    ],
  ])(
    "leaves the configPath of an object spread into the options that the file %s, and reports it",
    async (_name, body) => {
      const { transformed, findings } = await review(body);

      expect(transformed).toBeNull();
      expect(findings).toContainEqual({
        file: "scripts/release.ts",
        line: 2,
        message:
          "`base` is spread into the options of `deploy()` or `apply()`, and this file exports it or also uses it in another way, so its `configPath` was left as it is; v3 reads a `configPath` string as one path: pass the configs it lists as an array, one path per element, and update the code that reads `configPath` from `base`.",
        excerpt: 'configPath: "a.ts,b.ts"',
      });
    },
  );

  test("rewrites the configPath of an options object it reports for a spread", async () => {
    const { transformed, findings } = await review(
      'await deploy({ ...shared, configPath: "a.ts,b.ts" });\n',
    );

    expect(transformed).toBe(
      `${IMPORT}await deploy({ ...shared, configPath: ["a.ts", "b.ts"] });\n`,
    );
    expect(findings).toEqual([
      expect.objectContaining({
        line: 2,
        message: expect.stringContaining("This options object has a spread or a computed key"),
      }),
    ]);
  });

  test.each([
    [
      "options",
      'const base = { workspaceId: "ws" };\nawait deploy({ ...base, dryRun: true });\nawait deploy(base);\n',
    ],
    ["exported options", 'export const defaults: DeployOptions = { workspaceId: "ws" };\n'],
  ])("reports nothing for %s that set none of the deprecated names", async (_name, body) => {
    expect(await review(body)).toEqual({ transformed: null, findings: [] });
  });

  test("rewrites options typed through a namespace import and passed to its member", async () => {
    const { transformed, findings } = await reviewThroughRunner(
      "v3/cli-option-names",
      'import * as cli from "@tailor-platform/sdk/cli";\nconst options: cli.DeployOptions = { yes: true };\nawait cli.deploy(options);\n',
      "scripts/release.ts",
    );

    expect(transformed).toContain("const options: cli.DeployOptions = { confirm: () => true };");
    expect(findings).toEqual([]);
  });

  test("leaves calls through a name the file binds again and reports the import", async () => {
    const { transformed, findings } = await review(
      "export function run(deploy: (options: object) => void) {\n  deploy({ yes: true });\n}\n",
    );

    expect(transformed).toBeNull();
    expect(findings).toEqual([
      expect.objectContaining({
        line: 1,
        message: expect.stringContaining(
          `This file binds \`deploy\` again, so the options of calls through it were left as they are; ${REMOVED}: where a call reaches this import, ${UNSEEN_HOW}.`,
        ),
      }),
    ]);
  });

  test("leaves calls through a shadowed namespace and reports the import", async () => {
    const { transformed, findings } = await reviewThroughRunner(
      "v3/cli-option-names",
      'import * as cli from "@tailor-platform/sdk/cli";\nexport function run(cli: Cli) {\n  return cli.deploy({ yes: true });\n}\n',
      "scripts/release.ts",
    );

    expect(transformed).toBeNull();
    expect(findings).toEqual([
      expect.objectContaining({
        line: 1,
        message: expect.stringContaining("This file binds `cli` again"),
      }),
    ]);
  });

  test.each([
    [
      "loads the module with import()",
      'const { deploy } = await import("@tailor-platform/sdk/cli");\nawait deploy({ yes: true });\n',
      1,
      `through \`import()\`, which the codemod does not follow; ${REMOVED}: where the \`deploy()\` or \`apply()\` calls through it pass them, ${UNSEEN_HOW}.`,
    ],
    [
      "loads the module with require()",
      'const { deploy } = require("@tailor-platform/sdk/cli");\ndeploy({ yes: true });\n',
      1,
      "through `require()`",
    ],
    [
      "destructures deploy from a namespace import",
      'import * as cli from "@tailor-platform/sdk/cli";\nconst { deploy } = cli;\nawait deploy({ yes: true });\n',
      2,
      `other than as \`cli.member\`, so the codemod cannot see the options of the \`deploy()\` or \`apply()\` calls it reaches; ${REMOVED}: where they pass them, ${UNSEEN_HOW}.`,
    ],
    [
      "subscripts a namespace import",
      'import * as cli from "@tailor-platform/sdk/cli";\nawait cli["deploy"]({ yes: true });\n',
      2,
      "other than as `cli.member`",
    ],
    [
      "loads the module with a template literal in import()",
      "const cli = await import(`@tailor-platform/sdk/cli`);\nawait cli.deploy({ yes: true });\n",
      1,
      "through `import()`",
    ],
    [
      "loads the module with import() after a comment",
      'const { deploy } = await import(/* @vite-ignore */ "@tailor-platform/sdk/cli");\nawait deploy({ yes: true });\n',
      1,
      "through `import()`",
    ],
    [
      "passes a namespace import on and imports apply by name",
      'import { apply } from "@tailor-platform/sdk/cli";\nimport * as cli from "@tailor-platform/sdk/cli";\nregister(cli);\n',
      3,
      "other than as `cli.member`",
    ],
    [
      "exports a namespace import by name",
      'import * as cli from "@tailor-platform/sdk/cli";\nexport { cli };\n',
      2,
      "does not follow calls through a re-export",
    ],
    [
      "exports a namespace import as default",
      'import * as cli from "@tailor-platform/sdk/cli";\nexport default cli;\n',
      2,
      "does not follow calls through a re-export",
    ],
    [
      "exports a const that holds a namespace import",
      'import * as cli from "@tailor-platform/sdk/cli";\nexport const sdk = cli;\n',
      2,
      "does not follow calls through a re-export",
    ],
    [
      "exports an object that holds a namespace import as default",
      'import * as cli from "@tailor-platform/sdk/cli";\nexport default { cli };\n',
      2,
      "does not follow calls through a re-export",
    ],
    [
      "exports a const that holds a namespace import through an assertion",
      'import * as cli from "@tailor-platform/sdk/cli";\nexport const sdk = cli as typeof cli;\n',
      2,
      "does not follow calls through a re-export",
    ],
    [
      "exports an object that holds a namespace import under another key",
      'import * as cli from "@tailor-platform/sdk/cli";\nexport default { sdk: cli };\n',
      2,
      "does not follow calls through a re-export",
    ],
    [
      "exports an array that holds a namespace import as default",
      'import * as cli from "@tailor-platform/sdk/cli";\nexport default [cli];\n',
      2,
      "does not follow calls through a re-export",
    ],
    [
      "spreads a namespace import into an exported object",
      'import * as cli from "@tailor-platform/sdk/cli";\nexport const sdk = { ...cli, extra: 1 };\n',
      2,
      "does not follow calls through a re-export",
    ],
    [
      "exports deploy destructured from a namespace import",
      'import * as cli from "@tailor-platform/sdk/cli";\nexport const { deploy } = cli;\n',
      2,
      "other than as `cli.member`",
    ],
    [
      "exports deploy destructured from import()",
      'export const { deploy } = await import("@tailor-platform/sdk/cli");\n',
      1,
      "through `import()`",
    ],
    [
      "exports by name a const that holds a namespace import",
      'import * as cli from "@tailor-platform/sdk/cli";\nconst sdk = cli;\nexport { sdk };\n',
      2,
      "does not follow calls through a re-export",
    ],
    [
      "reads deploy from a namespace import without calling it",
      'import * as cli from "@tailor-platform/sdk/cli";\nconst run = cli.deploy;\n',
      2,
      "other than by calling it",
    ],
  ])("reports a file that %s, which it cannot follow", async (_name, source, line, message) => {
    const { transformed, findings } = await reviewThroughRunner(
      "v3/cli-option-names",
      source,
      "scripts/release.ts",
    );

    expect(transformed).toBeNull();
    expect(findings).toEqual([
      expect.objectContaining({ line, message: expect.stringContaining(message) }),
    ]);
  });

  test.each([
    [
      "destructures only other exports from import() and names apply elsewhere",
      'const { query } = await import("@tailor-platform/sdk/cli");\nawait query({ apply: true });\n',
    ],
    [
      "loads the module with import() only for other exports",
      'const { query } = await import("@tailor-platform/sdk/cli");\nawait query(options);\n',
    ],
    [
      "loads another module with require() and calls its deploy",
      'import { generate } from "@tailor-platform/sdk/cli";\nconst { deploy } = require("./sdk");\ndeploy({ yes: true });\n',
    ],
    [
      "passes a namespace import on without naming deploy",
      'import * as cli from "@tailor-platform/sdk/cli";\nregister(cli);\n',
    ],
    [
      "re-exports only other functions of the module",
      'export { generate } from "@tailor-platform/sdk/cli";\n',
    ],
    [
      "mocks the module in a test",
      'vi.mock("@tailor-platform/sdk/cli", () => ({ deploy: vi.fn() }));\n',
    ],
    [
      "reads the type of deploy",
      'import { deploy } from "@tailor-platform/sdk/cli";\ntype Deploy = typeof deploy;\n',
    ],
    [
      "uses another export of a namespace import",
      'import * as cli from "@tailor-platform/sdk/cli";\ncli.logger.info("done");\n',
    ],
    [
      "exports another function destructured from a namespace import",
      'import * as cli from "@tailor-platform/sdk/cli";\nexport const { generate } = cli;\n',
    ],
    [
      "holds a namespace import in a const it does not export",
      'import * as cli from "@tailor-platform/sdk/cli";\nconst sdk = cli;\n',
    ],
    [
      "binds deploy again and calls it without options",
      'import { deploy } from "@tailor-platform/sdk/cli";\nexport function run(deploy: () => void) {\n  deploy();\n}\n',
    ],
  ])("reports nothing for a file that %s", async (_name, source) => {
    expect(await reviewThroughRunner("v3/cli-option-names", source, "scripts/release.ts")).toEqual({
      transformed: null,
      findings: [],
    });
  });

  test("leaves deploy() and DeployOptions of another module alone", async () => {
    expect(
      await reviewThroughRunner(
        "v3/cli-option-names",
        'import { deploy } from "./deploy";\nimport type { DeployOptions } from "./types";\nimport * as cli from "@tailor-platform/sdk/cli";\nconst settings: DeployOptions = { noValidate: true };\nawait deploy(options);\nawait deploy({ yes: flag });\nawait cli.migrateGenerate({ yes: true });\n',
        "scripts/release.ts",
      ),
    ).toEqual({ transformed: null, findings: [] });
  });

  test("rewrites the options of apply() that v3/cli-apply-to-deploy renamed to deploy()", async () => {
    using tmp = tempDir("cli-option-names-");
    const file = path.join(tmp.dir, "scripts/release.ts");
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(
      file,
      'import { apply } from "@tailor-platform/sdk/cli";\nawait apply({ yes: true, noCache: true });\n',
    );

    await runCodemods(
      [runnableCodemod("v3/cli-apply-to-deploy"), runnableCodemod("v3/cli-option-names")],
      tmp.dir,
      false,
    );

    expect(await fs.promises.readFile(file, "utf-8")).toBe(
      'import { deploy } from "@tailor-platform/sdk/cli";\nawait deploy({ confirm: () => true, cache: false });\n',
    );
  });
});
