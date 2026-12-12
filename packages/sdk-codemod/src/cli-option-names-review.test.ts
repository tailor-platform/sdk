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

describe("deploy() yes / noValidate / noCache migration review", () => {
  test("rewrites literal options and reports nothing left to review", async () => {
    const { transformed, findings } = await review(
      "await deploy({ yes: true, noValidate: true, noCache: skipCache });\n",
    );

    expect(transformed).toBe(
      `${IMPORT}await deploy({ confirm: () => true, validate: false, cache: !skipCache });\n`,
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
    ["an awaited yes", "await deploy({ yes: await askUser() });\n", "this `yes` is not written"],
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
      `This options object has a spread or a computed key, which may set \`yes\`, \`noValidate\`, or \`noCache\`, so it was left as it is; they are removed in v3: where it sets them, ${HOW}.`,
    ],
    [
      "a computed key",
      "await deploy({ [key]: true, noCache: true });\n",
      "spread or a computed key",
    ],
    [
      "options passed as a variable from elsewhere",
      "await deploy(shared);\n",
      `This call passes options the codemod cannot see; \`yes\`, \`noValidate\`, and \`noCache\` are removed in v3: where the options set them, ${HOW}.`,
    ],
    ["options built by a call", "await deploy(buildOptions());\n", "cannot see"],
  ])("leaves %s unchanged and reports it", async (_name, body, message) => {
    const { transformed, findings } = await review(body);

    expect(transformed).toBeNull();
    expect(findings).toEqual([
      expect.objectContaining({ line: 2, message: expect.stringContaining(message) }),
    ]);
  });

  test("reports options passed as a parameter at the call", async () => {
    const { transformed, findings } = await review(
      "export async function run(options: DeployOptions) {\n  await deploy(options);\n}\n",
    );

    expect(transformed).toBeNull();
    expect(findings).toEqual([expect.objectContaining({ line: 3, excerpt: "deploy(options)" })]);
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

  test("rewrites a variable the file reads other options from", async () => {
    const { transformed, findings } = await review(
      "const options: DeployOptions = { yes: true, workspaceId };\nawait deploy(options);\nconsole.log(options.workspaceId);\n",
    );

    expect(transformed).toContain(
      "const options: DeployOptions = { confirm: () => true, workspaceId };",
    );
    expect(findings).toEqual([]);
  });

  test("reports nothing for options that set none of the deprecated names", async () => {
    expect(
      await review(
        'const base = { workspaceId: "ws" };\nawait deploy({ ...base, dryRun: true });\nawait deploy(base);\n',
      ),
    ).toEqual({ transformed: null, findings: [] });
  });

  test("leaves calls through a name the file binds again and reports the import", async () => {
    const { transformed, findings } = await review(
      "export function run(deploy: (options: object) => void) {\n  deploy({ yes: true });\n}\n",
    );

    expect(transformed).toBeNull();
    expect(findings).toEqual([
      expect.objectContaining({
        line: 1,
        message: expect.stringContaining("This file binds `deploy` again"),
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

  test("leaves deploy() of another module alone", async () => {
    expect(
      await reviewThroughRunner(
        "v3/cli-option-names",
        'import { deploy } from "./deploy";\nimport * as cli from "@tailor-platform/sdk/cli";\nawait deploy(options);\nawait deploy({ yes: flag });\nawait cli.migrateGenerate({ yes: true });\n',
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
