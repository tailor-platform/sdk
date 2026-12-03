import { describe, expect, test } from "vitest";
import { reportedFiles as reportedFilesOf } from "./test-helpers/review-files";

const reportedFiles = (relativePath: string, source: string): Promise<string[]> =>
  reportedFilesOf("v3/function-run-name-to-workflow-run", relativePath, source);

describe("function run --name review", () => {
  test.each([
    ["a shell script", "run.sh", "tailor function run a.ts --name validate-order\n"],
    ["the test-run alias", "run.sh", "tailor function test-run a.ts --name validate-order\n"],
    ["the -n alias", "run.sh", "tailor function run a.ts -n validate-order\n"],
    [
      "a package.json script",
      "package.json",
      '{"scripts":{"job":"tailor function run a.ts --name validate-order"}}\n',
    ],
    [
      "a GitHub Actions step",
      ".github/workflows/job.yml",
      "steps:\n  - run: tailor function run a.ts --name validate-order\n",
    ],
    [
      "a command in a string of a TypeScript file",
      "run.ts",
      'execSync("tailor function run a.ts --name validate-order");\n',
    ],
    [
      "--name on the line after a line continuation",
      "run.sh",
      "tailor function run a.ts \\\n  --name validate-order\n",
    ],
    [
      "a global option between function and run",
      "run.sh",
      "tailor function --verbose run a.ts --name validate-order\n",
    ],
    [
      "an Actions expression holding && and || before --name",
      ".github/workflows/job.yml",
      "steps:\n  - run: tailor function run a.ts -w ${{ github.ref == 'refs/heads/main' && vars.PROD_WS || vars.DEV_WS }} --name x\n",
    ],
    [
      "an Actions expression holding || as a global option value",
      ".github/workflows/job.yml",
      "steps:\n  - run: tailor function -e ${{ inputs.env || '.env' }} run a.ts --name x\n",
    ],
    ["a Windows path before --name", "run.cmd", "tailor function run C:\\proj\\a.ts --name x\r\n"],
    ["a quoted argument holding a separator", "run.sh", 'tailor function run "a;b.ts" --name x\n'],
    [
      "a quoted argument before --name in a package.json script",
      "package.json",
      JSON.stringify({ scripts: { job: 'tailor function run "a b.ts" --name x' } }),
    ],
    [
      "a JSON argument before --name in a package.json script",
      "package.json",
      JSON.stringify({ scripts: { job: `tailor function run a.ts --arg '{"n":1}' --name x` } }),
    ],
    [
      "a Windows path before --name in a package.json script",
      "package.json",
      JSON.stringify({ scripts: { job: "tailor function run C:\\proj\\a.ts --name x" } }),
    ],
    [
      "--name after a PowerShell backtick continuation",
      "run.ps1",
      "tailor function run a.ts `\n  --name x\n",
    ],
    [
      "--name after a cmd caret continuation",
      "run.cmd",
      "tailor function run a.ts ^\r\n  --name x\r\n",
    ],
    [
      "--name on its own line of a folded YAML scalar",
      ".github/workflows/job.yml",
      "steps:\n  - run: >-\n      tailor function run a.ts\n      --name x\n",
    ],
    [
      "an argv array passed to a process call",
      "run.ts",
      'spawnSync("tailor", ["function", "run", "a.ts", "--name", "x"]);\n',
    ],
    [
      "an argv array held in a variable",
      "run.ts",
      'const argv = ["tailor", "function", "run", "a.ts", "--name", "x"];\n',
    ],
    ["a double-quoted --name", "run.sh", 'tailor function run a.ts "--name" x\n'],
    ["a single-quoted --name", "run.sh", "tailor function run a.ts '--name' x\n"],
    ["a double-quoted -n", "run.sh", 'tailor function run a.ts "-n" x\n'],
    ["a quoted --name with a value joined by =", "run.sh", 'tailor function run a.ts "--name=x"\n'],
    [
      "a quoted --name in a package.json script",
      "package.json",
      JSON.stringify({ scripts: { job: 'tailor function run a.ts "--name" x' } }),
    ],
    [
      "a quoted --name in a string of a TypeScript file",
      "run.ts",
      "execSync('tailor function run a.ts \"--name\" x');\n",
    ],
    [
      "an escaped backslash before --name in a string of a TypeScript file",
      "run.ts",
      'execSync("tailor function run C:\\\\proj\\\\a.ts --name x");\n',
    ],
    [
      "a Windows path before --name in a String.raw template of a TypeScript file",
      "run.ts",
      "execSync(String.raw`tailor function run C:\\new\\test.ts --name x`);\n",
    ],
    [
      "a newline escape inside a double-quoted argument in a string of a TypeScript file",
      "run.ts",
      'execSync("tailor function run a.ts --arg \\"a\\nb\\" --name x");\n',
    ],
    [
      "a newline escape inside a single-quoted JSON argument in a string of a TypeScript file",
      "run.ts",
      "execSync(\"tailor function run a.ts --arg '{\\n}' --name job\");\n",
    ],
    [
      "--name in the second script of a compact package.json",
      "package.json",
      JSON.stringify({ scripts: { a: "tailor deploy", b: "tailor function run a.ts --name x" } }),
    ],
    [
      "--name in a command outside scripts of a compact package.json",
      "package.json",
      JSON.stringify({
        scripts: { a: "tailor deploy" },
        "lint-staged": { "*.ts": "tailor function run a.ts --name x" },
      }),
    ],
    [
      "--name in a package.json that is not valid JSON",
      "package.json",
      '{"scripts":{"a":"tailor function run a.ts --name x",}}',
    ],
    [
      "a template substitution right after --name in a string of a TypeScript file",
      "run.ts",
      "execSync(`tailor function run a.ts --name${suffix} x`);\n",
    ],
    [
      "a template substitution before --name in a string of a TypeScript file",
      "run.ts",
      "execSync(`tailor function run ${file} --name x`);\n",
    ],
  ])("reports %s", async (_name, relativePath, source) => {
    expect(await reportedFiles(relativePath, source)).toEqual([relativePath]);
  });

  test.each([
    ["a function run without --name", "run.sh", "tailor function run a.ts --arg '{}'\n"],
    ["--name of another command", "run.sh", "tailor workspace create --name my-app\n"],
    [
      "--name after an Actions expression that does not close",
      ".github/workflows/job.yml",
      "steps:\n  - run: tailor function run a.ts -w ${{x --name y\n",
    ],
    [
      "--name of another command chained after function run with &&",
      "run.sh",
      "tailor function run a.ts && tailor workspace create --name my-app\n",
    ],
    [
      "--name of another command chained after function run with ;",
      "run.sh",
      "tailor function run a.ts; tailor workspace create --name my-app\n",
    ],
    [
      "--name of another command piped from function run",
      "run.sh",
      "tailor function run a.ts | tailor workspace create --name my-app\n",
    ],
    [
      "--name text inside a single-quoted argument",
      "run.sh",
      `tailor function run a.ts --arg '{"text":" --name example"}'\n`,
    ],
    [
      "--name text inside a double-quoted argument",
      "run.sh",
      'tailor function run a.ts --arg "text --name example"\n',
    ],
    [
      "--name of function get in the next script of a pretty-printed package.json",
      "package.json",
      JSON.stringify(
        { scripts: { a: "tailor function run a.ts", b: "tailor function get --name x" } },
        null,
        2,
      ),
    ],
    [
      "--name of function get in the next quoted step of a workflow",
      ".github/workflows/job.yml",
      'steps:\n  - run: "tailor function run a.ts"\n  - run: "tailor function get --name x"\n',
    ],
    [
      "--name of function get in the next script of a compact package.json",
      "package.json",
      JSON.stringify({
        scripts: { a: "tailor function run a.ts", b: "tailor function get --name x" },
      }),
    ],
    [
      "--name of another command in the next script of a compact package.json",
      "package.json",
      JSON.stringify({
        scripts: { a: "tailor function run a.ts", b: "tailor workspace create --name x" },
      }),
    ],
    [
      "--name of another command in the next script of a compact package.json that starts with a byte order mark",
      "package.json",
      `\uFEFF${JSON.stringify({
        scripts: { a: "tailor function run a.ts", b: "tailor workspace create --name x" },
      })}`,
    ],
    [
      "-n in a later key of a compact package.json",
      "package.json",
      JSON.stringify({ scripts: { a: "tailor function run a.ts" }, description: "x -n y" }),
    ],
    [
      "many lines opening a quote without closing it, without taking quadratic time",
      "run.sh",
      `tailor function run a.ts "\n`.repeat(3000),
    ],
    [
      "a line of many escaped quotes without --name, without taking exponential time",
      "run.sh",
      `tailor function run ${String.raw`\"`.repeat(20000)}\n`,
    ],
    [
      "--name of another command in a separate string of a TypeScript file",
      "run.ts",
      'const a = "tailor function run a.ts"; const b = "tailor workspace create --name app";\n',
    ],
    [
      "--name of another command inside a shell function named run",
      "run.sh",
      "function run() { tailor workspace create --name app; }\n",
    ],
    [
      "--name of another command inside a shell function named run, declared without parentheses",
      "run.sh",
      "function run { tailor workspace create --name app; }\n",
    ],
    [
      "--name of another command on the next line of a shell script",
      "run.sh",
      "tailor function run a.ts\ntailor workspace create --name app\n",
    ],
    [
      "--name text inside an argument in a package.json script",
      "package.json",
      JSON.stringify({
        scripts: { job: `tailor function run a.ts --arg '{"text":" --name example"}'` },
      }),
    ],
    [
      "--name of another command in an argv array",
      "run.ts",
      'spawnSync("tailor", ["workspace", "create", "--name", "app"]);\n',
    ],
    [
      "--name of another command in an argv array next to a function run array",
      "run.ts",
      'spawnSync("tailor", ["function", "run", "a.ts"]); spawnSync("tailor", ["workspace", "create", "--name", "app"]);\n',
    ],
    ["--name of function get", "run.sh", "tailor function get --name x\n"],
    ["-n of function get", "run.sh", "tailor function get -n x\n"],
    ["a quoted --name of function get", "run.sh", 'tailor function get "--name" x\n'],
    ["a quoted --name of another command", "run.sh", 'tailor workspace create "--name" app\n'],
    [
      "-n of another command on the next line after a newline escape in a template string",
      "run.ts",
      "execSync(`tailor function run ${file}\\necho -n done\\n`);\n",
    ],
    [
      "a quoted --name of another command in a template string",
      "run.ts",
      "execSync(`tailor workspace create ${a} '--name' app`);\n",
    ],
  ])("does not report %s", async (_name, relativePath, source) => {
    expect(await reportedFiles(relativePath, source)).toEqual([]);
  });
});
