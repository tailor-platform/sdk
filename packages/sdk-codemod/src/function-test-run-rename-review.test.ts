import * as fs from "node:fs";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { describe, expect, test } from "vitest";
import { runCodemods } from "./runner";
import { runnableCodemod } from "./test-helpers/codemods";

const entry = runnableCodemod("v3/function-test-run-rename");

async function run(relativePath: string, source: string) {
  using tmp = tempDir("function-test-run-");
  const file = path.join(tmp.dir, relativePath);
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  await fs.promises.writeFile(file, source, "utf-8");
  const result = await runCodemods([entry], tmp.dir, false);
  return { result, output: await fs.promises.readFile(file, "utf-8") };
}

describe("function test-run rename", () => {
  test.each([
    ["tailor function --json test-run a.ts\n", "tailor function --json run a.ts\n"],
    ["tailor --json function test-run a.ts\n", "tailor --json function run a.ts\n"],
  ])("rewrites %j and leaves nothing to warn about", async (source, expected) => {
    const { result, output } = await run("run.sh", source);

    expect(output).toBe(expected);
    expect(result.warnings).toEqual([]);
  });

  test.each([
    ["a package runner", "npx @tailor-platform/sdk function test-run a.ts\n"],
    [
      "a package runner with a global option before function",
      "npx @tailor-platform/sdk --json function test-run a.ts\n",
    ],
    [
      "a package runner with a global option after function",
      "npx @tailor-platform/sdk function --json test-run a.ts\n",
    ],
    [
      "a global option that takes a value after function",
      "npx @tailor-platform/sdk function -e .env test-run a.ts\n",
    ],
  ])("warns when %s still names test-run after the rewrite", async (_name, source) => {
    const { result, output } = await run("run.sh", source);

    expect(output).toBe(source);
    expect(result.warnings).toEqual([
      expect.stringContaining("was not migrated automatically (rule: v3/function-test-run-rename)"),
    ]);
  });

  test.each([
    [
      "a short option and its value",
      "spawn('tailor', ['function', '-e', '.env', 'test-run', 'a.ts']);\n",
    ],
    [
      "a long option and its value",
      "spawn('tailor', ['function', '--env-file', '.env', 'test-run', 'a.ts']);\n",
    ],
    ["a flag", "spawn('tailor', ['function', '--json', 'test-run', 'a.ts']);\n"],
    [
      "a camelCase long option and a value with a space",
      "spawn('tailor', ['function', '--envFile', '.env local', 'test-run', 'a.ts']);\n",
    ],
    [
      "a camelCase option that has no short alias and a value with a space",
      "spawn('tailor', ['function', '--envFileIfExists', '.env local', 'test-run', 'a.ts']);\n",
    ],
    [
      "joined short aliases and a value with a space",
      "spawn('tailor', ['function', '-je', '.env local', 'test-run', 'a.ts']);\n",
    ],
  ])("warns about an argv array with %s before test-run", async (_name, source) => {
    const { result, output } = await run("run.ts", source);

    expect(output).toBe(source);
    expect(result.warnings).toEqual([
      expect.stringContaining("was not migrated automatically (rule: v3/function-test-run-rename)"),
    ]);
  });

  test.each([
    ["a shell script", "run.sh", "tailorctl workspace function test-run -s a.js\n"],
    ["a continued line", "run.sh", "tailorctl workspace \\\n  function test-run -s a.js\n"],
    [
      "an argv array",
      "run.ts",
      'run(["tailorctl", "workspace", "function", "test-run", "-s", "a.js"]);\n',
    ],
    ["a source string", "run.ts", 'exec("tailorctl workspace function test-run -s a.js");\n'],
  ])("does not warn about tailorctl in %s", async (_name, relativePath, source) => {
    const { result, output } = await run(relativePath, source);

    expect(output).toBe(source);
    expect(result.warnings).toEqual([]);
  });

  test.each([
    [
      "on its line",
      "run.sh",
      "tailorctl login && npx @tailor-platform/sdk function test-run a.ts\n",
    ],
    [
      "on the line before",
      "run.sh",
      "tailorctl login\nnpx @tailor-platform/sdk function test-run a.ts\n",
    ],
    [
      "in a substitution",
      "run.sh",
      "TOKEN=$(tailorctl token) npx @tailor-platform/sdk function test-run a.ts\n",
    ],
    [
      "in the same sentence",
      "README.md",
      "Instead of `tailorctl`, run `npx @tailor-platform/sdk function test-run a.ts`.\n",
    ],
    [
      "in another script",
      "package.json",
      '{"scripts":{"login":"tailorctl login","run":"npx @tailor-platform/sdk function test-run a.ts"}}\n',
    ],
    [
      "in the name of its script",
      "package.json",
      '{"scripts":{"via-tailorctl":"npx @tailor-platform/sdk function test-run a.ts"}}\n',
    ],
    [
      "in the same list",
      "package.json",
      '{"steps":["tailorctl login","npx @tailor-platform/sdk function test-run a.ts"]}\n',
    ],
    [
      "in another list",
      "package.json",
      '{"steps":[["tailorctl login"],["npx @tailor-platform/sdk function test-run a.ts"]]}\n',
    ],
    [
      "in another object",
      "package.json",
      '{"steps":[{"run":"tailorctl login"},"npx @tailor-platform/sdk function test-run a.ts"]}\n',
    ],
  ])("warns about a command after a tailorctl command %s", async (_name, relativePath, source) => {
    const { result } = await run(relativePath, source);

    expect(result.warnings).toHaveLength(1);
  });

  test("shows the text it found on one line", async () => {
    const { result } = await run(
      "run.sh",
      "npx @tailor-platform/sdk function \\\n  --env-file .env \\\n  test-run a.ts\n",
    );

    expect(result.warnings).toEqual([
      "run.sh: contains function \\ --env-file .env \\ test-run but was not migrated automatically (rule: v3/function-test-run-rename). Manual migration may be needed.",
    ]);
  });

  test.each([
    ["a shell script", "run.sh", "tailor function --env-file test-run run a.ts\n"],
    ["a shell script with a short option", "run.sh", "tailor function -e test-run run a.ts\n"],
    [
      "a shell script with a camelCase option",
      "run.sh",
      "tailor function --envFile test-run run a.ts\n",
    ],
  ])(
    "does not warn about %s whose env file is named test-run",
    async (_name, relativePath, source) => {
      const { result, output } = await run(relativePath, source);

      expect(output).toBe(source);
      expect(result.warnings).toEqual([]);
    },
  );

  test.each([
    ["a short option", "spawn('tailor', ['function', '-e', 'test-run', 'run', 'a.ts']);\n"],
    [
      "a camelCase long option",
      "spawn('tailor', ['function', '--envFile', 'test-run', 'run', 'a.ts']);\n",
    ],
    ["joined short aliases", "spawn('tailor', ['function', '-je', 'test-run', 'run', 'a.ts']);\n"],
  ])(
    "does not warn about an argv array whose value for %s is named test-run",
    async (_name, source) => {
      const { result, output } = await run("run.ts", source);

      expect(output).toBe(source);
      expect(result.warnings).toEqual([]);
    },
  );
});
