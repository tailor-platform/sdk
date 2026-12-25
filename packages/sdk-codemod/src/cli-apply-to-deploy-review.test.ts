import { describe, expect, test } from "vitest";
import { reviewThroughRunner } from "./test-helpers/codemods";

const review = (source: string) =>
  reviewThroughRunner("v3/cli-apply-to-deploy", source, "scripts/release.ts");

describe("@tailor-platform/sdk/cli apply -> deploy migration review", () => {
  test("rewrites a static import and a named re-export and reports nothing left to review", async () => {
    const source = `import { apply } from "@tailor-platform/sdk/cli";
export { apply as legacyDeploy } from "@tailor-platform/sdk/cli";
await apply({ dryRun: true });
`;

    const { transformed, findings } = await review(source);

    expect(transformed).toContain('import { deploy } from "@tailor-platform/sdk/cli";');
    expect(transformed).toContain(
      'export { deploy as legacyDeploy } from "@tailor-platform/sdk/cli";',
    );
    expect(transformed).toContain("await deploy({ dryRun: true });");
    expect(findings).toEqual([]);
  });

  test("flags the statement in a function body that destructures apply from a dynamic import", async () => {
    const source = `export async function release() {
  const { apply } = await import("@tailor-platform/sdk/cli");
  await apply({ dryRun: true });
}
`;

    const { transformed, findings } = await review(source);

    expect(transformed).toBeNull();
    expect(findings).toEqual([
      {
        file: "scripts/release.ts",
        line: 2,
        message:
          "This file names apply or ApplyOptions, which v3 removes from @tailor-platform/sdk/cli; where it reads them through this import(), read deploy or DeployOptions instead.",
        excerpt: 'const { apply } = await import("@tailor-platform/sdk/cli");',
      },
    ]);
  });

  test("flags a type import() in a file that names only ApplyOptions", async () => {
    const source = `type Options = import("@tailor-platform/sdk/cli").ApplyOptions;
`;

    const { findings } = await review(source);

    expect(findings.map((finding) => finding.line)).toEqual([1]);
  });

  test("flags an import() bound to a name that a later statement reads apply through", async () => {
    const source = `const cli = await import("@tailor-platform/sdk/cli");
type Cli = typeof import("@tailor-platform/sdk/cli");
const options: Cli["ApplyOptions"] = { dryRun: true };
await cli.apply(options);
`;

    const { findings } = await review(source);

    expect(findings.map((finding) => finding.line)).toEqual([1, 2]);
  });

  test("leaves dynamic and namespace imports that read only deploy alone", async () => {
    const source = `import * as cli from "@tailor-platform/sdk/cli";
const { deploy: reapply } = await import("@tailor-platform/sdk/cli");
const applyDefaults = (await import("@tailor-platform/sdk/cli")).deploy;
register(cli);
export function run(cli: Cli) {
  return cli.deploy();
}
await reapply({ dryRun: true });
await applyDefaults({ dryRun: false });
`;

    const { transformed, findings } = await review(source);

    expect(transformed).toBeNull();
    expect(findings).toEqual([]);
  });

  test.each([
    [
      "a call",
      'await import("@tailor-platform/sdk/cli")',
      "{ query: run, 'deploy': start, show = true }",
      [],
    ],
    ["require()", 'require("@tailor-platform/sdk/cli")', "{ query }", []],
    ["a rest element", 'await import("@tailor-platform/sdk/cli")', "{ query, ...cli }", [1]],
    ["a computed key", 'await import("@tailor-platform/sdk/cli")', "{ query, [name]: run }", [1]],
    ["apply renamed", 'await import("@tailor-platform/sdk/cli")', "{ query, apply: run }", [1]],
  ])(
    "judges a load destructured with %s by the exports it takes, not by an apply elsewhere",
    async (_name, load, pattern, lines) => {
      const { findings } = await review(
        `const ${pattern} = ${load};\nawait run({ apply: argv.includes("--apply") });\n`,
      );

      expect(findings.map((finding) => finding.line)).toEqual(lines);
    },
  );

  test("flags an export * of the module", async () => {
    const source = `export * from "@tailor-platform/sdk/cli";
`;

    const { findings } = await review(source);

    expect(findings).toEqual([
      {
        file: "scripts/release.ts",
        line: 1,
        message:
          "This re-exports apply and ApplyOptions from @tailor-platform/sdk/cli, which v3 removes; change the modules that import them through this file to deploy and DeployOptions.",
        excerpt: 'export * from "@tailor-platform/sdk/cli";',
      },
    ]);
  });

  test.each([
    {
      name: "a value",
      source: `import * as cli from "@tailor-platform/sdk/cli";
export function run(cli: { apply(): void }) {
  cli.apply();
}
`,
    },
    {
      name: "a type",
      source: `import type * as cli from "@tailor-platform/sdk/cli";
export function run(cli: string, options: cli.ApplyOptions) {
  return [cli, options];
}
`,
    },
  ])(
    "leaves a namespace alone when a local binding shadows its name, and reports the import read as $name",
    async ({ source }) => {
      const { transformed, findings } = await review(source);

      expect(transformed).toBeNull();
      expect(findings.map((finding) => finding.line)).toEqual([1]);
    },
  );

  test("points an aliased import at deploy and leaves other apply references alone", async () => {
    const source = `import { apply as run, type ApplyOptions as Options } from "@tailor-platform/sdk/cli";
const options: Options = {};
await run(options);
export const unbound = typeof apply;
`;

    const { transformed, findings } = await review(source);

    expect(transformed)
      .toBe(`import { deploy as run, type DeployOptions as Options } from "@tailor-platform/sdk/cli";
const options: Options = {};
await run(options);
export const unbound = typeof apply;
`);
    expect(findings).toEqual([]);
  });

  test.each([
    {
      name: "a local declaration of deploy",
      source: `import { apply } from "@tailor-platform/sdk/cli";
const deploy = () => apply({ dryRun: true });
`,
    },
    {
      name: "deploy imported beside apply",
      source: `import { apply, deploy } from "@tailor-platform/sdk/cli";
await apply({ dryRun: true });
`,
    },
    {
      name: "a nested generator named deploy",
      source: `import { apply } from "@tailor-platform/sdk/cli";
export function run() {
  function* deploy() {}
  return apply({ dryRun: true });
}
`,
    },
    {
      name: "a parameter named apply",
      source: `import { apply } from "@tailor-platform/sdk/cli";
export const run = (apply: () => void) => apply();
await apply({ dryRun: true });
`,
    },
  ])(
    "leaves an import of apply alone and reports it when the file has $name",
    async ({ source }) => {
      const { transformed, findings } = await review(source);

      expect(transformed).toBeNull();
      expect(findings.map(({ line, message }) => ({ line, message }))).toEqual([
        {
          line: 1,
          message:
            "This file binds deploy or another apply, so this import of apply from @tailor-platform/sdk/cli was left as it is: import deploy in its place, under another name where this file already binds deploy, and rename the uses of apply that read it.",
        },
      ]);
    },
  );

  test.each([
    { name: "an interface", declaration: "interface DeployOptions {}" },
    {
      name: "a type parameter",
      declaration: "export const wrap = <DeployOptions,>(value: DeployOptions) => value;",
    },
    {
      name: "an infer type",
      declaration: "type Unwrap<T> = T extends Promise<infer DeployOptions> ? DeployOptions : T;",
    },
  ])(
    "renames apply and reports ApplyOptions when the file declares DeployOptions as $name",
    async ({ declaration }) => {
      const source = `import { apply, type ApplyOptions } from "@tailor-platform/sdk/cli";
${declaration}
await apply({} satisfies ApplyOptions);
`;

      const { transformed, findings } = await review(source);

      expect(transformed)
        .toBe(`import { deploy, type ApplyOptions } from "@tailor-platform/sdk/cli";
${declaration}
await deploy({} satisfies ApplyOptions);
`);
      expect(findings.map(({ line, message }) => ({ line, message }))).toEqual([
        {
          line: 1,
          message:
            "This file binds DeployOptions or another ApplyOptions, so this import of ApplyOptions from @tailor-platform/sdk/cli was left as it is: import DeployOptions in its place, under another name where this file already binds DeployOptions, and rename the uses of ApplyOptions that read it.",
        },
      ]);
    },
  );

  test("names both left imports in one finding when the file binds deploy and DeployOptions", async () => {
    const source = `import { apply, type ApplyOptions } from "@tailor-platform/sdk/cli";
const deploy = (options: ApplyOptions) => apply(options);
interface DeployOptions {}
`;

    const { transformed, findings } = await review(source);

    expect(transformed).toBeNull();
    expect(findings.map(({ line, message }) => ({ line, message }))).toEqual([
      {
        line: 1,
        message:
          "This file binds deploy or another apply, so this import of apply from @tailor-platform/sdk/cli was left as it is: import deploy in its place, under another name where this file already binds deploy, and rename the uses of apply that read it. This file binds DeployOptions or another ApplyOptions, so this import of ApplyOptions from @tailor-platform/sdk/cli was left as it is: import DeployOptions in its place, under another name where this file already binds DeployOptions, and rename the uses of ApplyOptions that read it.",
      },
    ]);
  });

  test("flags a namespace import used other than as a member access", async () => {
    const source = `import * as cli from "@tailor-platform/sdk/cli";
vi.spyOn(cli, "apply");
const { apply } = cli;
await cli.apply({ dryRun: true });
`;

    const { transformed, findings } = await review(source);

    expect(transformed).toContain("await cli.deploy({ dryRun: true });");
    expect(findings.map((finding) => finding.line)).toEqual([2, 3]);
  });

  test("parses a .ts file as TypeScript even when it contains a closing tag", async () => {
    const source = `import * as cli from "@tailor-platform/sdk/cli";
const options = <Options>{ dryRun: true };
await cli.apply(options);
const { apply } = await import("@tailor-platform/sdk/cli");
const closingTag = "</div>";
`;

    const { transformed, findings } = await review(source);

    expect(transformed).toContain("await cli.deploy(options);");
    expect(findings.map((finding) => finding.line)).toEqual([4]);
  });

  test("leaves a mock and a dynamic import of another module alone", async () => {
    const source = `import { deploy } from "@tailor-platform/sdk/cli";
vi.mock("./release-helpers", () => ({ apply: vi.fn() }));
const { apply } = await import("./release-helpers");
`;

    const { findings } = await review(source);

    expect(findings).toEqual([]);
  });

  test.each([
    {
      name: "named",
      source: `import { apply } from "@tailor-platform/sdk/cli";
import { cliMocks } from "./mocks";
await apply();
vi.mock("@tailor-platform/sdk/cli", () => cliMocks);
`,
      rewritten: "await deploy();",
    },
    {
      name: "aliased",
      source: `import { apply as release } from "@tailor-platform/sdk/cli";
import { cliMocks } from "./mocks";
await release();
vi.mock("@tailor-platform/sdk/cli", async () => ({ ...(await vi.importActual("@tailor-platform/sdk/cli")), ...cliMocks }));
`,
      rewritten: "import { deploy as release }",
      excerpt:
        'vi.mock("@tailor-platform/sdk/cli", async () => ({ ...(await vi.importActual("@tailor-platform/sdk/cli")), ...cliMocks }));',
    },
    {
      name: "namespace",
      source: `import * as cli from "@tailor-platform/sdk/cli";
import { cliMocks } from "./mocks";
await cli.apply();
vi.mock("@tailor-platform/sdk/cli", () => cliMocks);
`,
      rewritten: "await cli.deploy();",
    },
  ])(
    "reports a mock whose factory is defined outside the call in a file whose $name import of apply it rewrote",
    async ({
      source,
      rewritten,
      excerpt = 'vi.mock("@tailor-platform/sdk/cli", () => cliMocks);',
    }) => {
      const { transformed, findings } = await review(source);

      expect(transformed).toContain(rewritten);
      expect(findings).toEqual([
        {
          file: "scripts/release.ts",
          line: 4,
          message:
            "This file read apply from @tailor-platform/sdk/cli, which v3 removes, and now reads deploy; where this call's mock factory, defined outside the call, or a manual mock of the module defines apply, define deploy there instead.",
          excerpt,
        },
      ]);
    },
  );

  test.each([
    {
      name: "the file's own pass",
      source: `import * as cli from "@tailor-platform/sdk/cli";
import { cliMocks } from "./mocks";
const options = <Options>{ dryRun: true };
await cli.apply(options);
vi.mock("@tailor-platform/sdk/cli", () => cliMocks);
const closingTag = "</div>";
`,
      lines: [5],
    },
    {
      name: "the rewritten file's pass",
      source: `import { apply } from "@tailor-platform/sdk/cli";
import { cliMocks } from "./mocks";
const options = <Options>{ dryRun: true };
await apply(options);
helper.apply(null, []);
vi.mock("@tailor-platform/sdk/cli", () => cliMocks);
const closingTag = "</div>";
`,
      lines: [6],
    },
  ])(
    "parses a .ts file with a closing tag as TypeScript in $name before the rewrite",
    async ({ source, lines }) => {
      const { findings } = await review(source);

      expect(findings.map((finding) => finding.line)).toEqual(lines);
    },
  );

  test.each([
    {
      name: "names that only contain apply",
      source: `vi.mock("@tailor-platform/sdk/cli", () => ({ deploy: vi.fn(), applyDefaults: vi.fn(), reapply: vi.fn() }));
`,
    },
    {
      name: "apply only in a comment and in a longer string",
      source: `// apply the seed after deploy
vi.mock("@tailor-platform/sdk/cli", () => ({ deploy: vi.fn() }));
const { deploy } = await import("@tailor-platform/sdk/cli");
execSync(\`tailor seed apply --workspace-id \${id}\`);
`,
    },
    {
      name: "a mock factory defined outside the call and only ApplyOptions to rewrite",
      source: `import type { ApplyOptions } from "@tailor-platform/sdk/cli";
import { cliMocks } from "./mocks";
vi.mock("@tailor-platform/sdk/cli", () => cliMocks);
export const options: ApplyOptions = {};
`,
    },
    {
      name: "a type import() and an apply import the codemod rewrites",
      source: `import { apply } from "@tailor-platform/sdk/cli";
type Cli = typeof import("@tailor-platform/sdk/cli");
await apply();
`,
    },
  ])("leaves calls that name the module alone in a file with $name", async ({ source }) => {
    const { findings } = await review(source);

    expect(findings).toEqual([]);
  });

  test("flags a type import() in a file that indexes it with the string apply", async () => {
    const source = `type Apply = (typeof import("@tailor-platform/sdk/cli"))["apply"];
`;

    const { findings } = await review(source);

    expect(findings.map((finding) => finding.line)).toEqual([1]);
  });

  test("reports a mock factory that spreads a dynamic import of the module once, as a call", async () => {
    const source = `import { apply } from "@tailor-platform/sdk/cli";
vi.mock("@tailor-platform/sdk/cli", async () => ({ ...(await import("@tailor-platform/sdk/cli")), apply: vi.fn() }));
`;

    const { transformed, findings } = await review(source);

    expect(transformed).toContain('import { deploy } from "@tailor-platform/sdk/cli";');
    expect(findings.map(({ line, message }) => ({ line, message }))).toEqual([
      {
        line: 2,
        message:
          "This file names apply or ApplyOptions, which v3 removes from @tailor-platform/sdk/cli; where this call mocks or reads them, define or read deploy and DeployOptions instead.",
      },
    ]);
  });

  test.each([
    {
      name: "a mock whose factory is defined outside the call",
      source: `import { apply } from "@tailor-platform/sdk/cli";
const sdk = vi.hoisted(() => ({ apply: vi.fn() }));
vi.mock("@tailor-platform/sdk/cli", () => sdk);
`,
      line: 3,
    },
    {
      name: "importActual",
      source: `const actual = await vi.importActual("@tailor-platform/sdk/cli");
await actual.apply({ dryRun: true });
`,
      line: 1,
    },
    {
      name: "a mock factory that returns apply in shorthand",
      source: `const apply = vi.fn();
vi.mock("@tailor-platform/sdk/cli", () => ({ apply }));
`,
      line: 2,
    },
    {
      name: "a commented template-literal module name",
      source: `vi.mock(/* the CLI */ \`@tailor-platform/sdk/cli\`, () => ({ apply: vi.fn() }));
`,
      line: 1,
    },
  ])("reports $name in a file that names apply", async ({ source, line }) => {
    const { findings } = await review(source);

    expect(findings.map((finding) => ({ line: finding.line, message: finding.message }))).toEqual([
      {
        line,
        message:
          "This file names apply or ApplyOptions, which v3 removes from @tailor-platform/sdk/cli; where this call mocks or reads them, define or read deploy and DeployOptions instead.",
      },
    ]);
  });
});
