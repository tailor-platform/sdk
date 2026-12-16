import { describe, expect, test } from "vitest";
import { reviewThroughRunner } from "./test-helpers/codemods";

async function reportedFiles(
  source: string,
  relativePath = "scripts/publish.ts",
): Promise<string[]> {
  const { findings } = await reviewThroughRunner(
    "v3/cli-static-website-show-progress",
    source,
    relativePath,
  );
  return [...new Set(findings.map((finding) => finding.file))];
}

const FOUR_ARGUMENTS = "await deployStaticWebsite(client, ws, name, dist);\n";

describe("deployStaticWebsite() showProgress argument review", () => {
  test.each([
    ["a literal true", 'await deployStaticWebsite(client, workspaceId, "web", "./dist", true);'],
    ["a variable", "await deployStaticWebsite(client, workspaceId, name, distDir, showProgress);"],
    [
      "arguments over several lines",
      "await deployStaticWebsite(\n  client,\n  workspaceId,\n  name,\n  distDir,\n  false,\n);",
    ],
    [
      "arguments holding calls, arrays, objects, and strings with commas",
      'await deployStaticWebsite(client, ws.id, ["a", "b"].join(","), path.resolve(root, join("a, b")), process.stdout.isTTY);',
    ],
    [
      "a template literal argument",
      "await deployStaticWebsite(client, `${ws}`, name, `${root}/dist`, !quiet);",
    ],
    [
      "an import that renames it",
      'import { deployStaticWebsite as publish } from "@tailor-platform/sdk/cli";\nawait publish(client, workspaceId, name, distDir, true);',
    ],
    [
      "an import from another module that renames it",
      'import { deployStaticWebsite as publish } from "./sdk";\nawait publish(client, workspaceId, name, distDir, true);',
    ],
    [
      "a renaming destructure of import()",
      'const { deployStaticWebsite: publish } = await import("@tailor-platform/sdk/cli");\nawait publish(client, workspaceId, name, distDir, true);',
    ],
    [
      "arguments nested three levels deep",
      'await deployStaticWebsite(client, ws, name, path.join(root, path.relative(cwd, resolve("x"))), true);',
    ],
    ["a nested array argument", "await deployStaticWebsite(client, ws, [[a]].join(), dist, true);"],
    ["spread arguments", "await deployStaticWebsite(...args, true);"],
    ["a namespace member", "await cli.deployStaticWebsite(client, ws, name, dist, true);"],
    ["a subscript", 'await cli["deployStaticWebsite"](client, ws, name, dist, true);'],
    [
      "a template literal subscript",
      "await cli[`deployStaticWebsite`](client, ws, name, dist, true);",
    ],
    ["call()", "await deployStaticWebsite.call(null, client, ws, name, dist, true);"],
  ])("flags a call with %s", async (_name, source) => {
    expect(await reportedFiles(`${source}\n`)).toEqual(["scripts/publish.ts"]);
  });

  test.each([
    ["four arguments", 'await deployStaticWebsite(client, workspaceId, "web", "./dist");'],
    [
      "four arguments and a trailing comma",
      "await deployStaticWebsite(\n  client,\n  workspaceId,\n  name,\n  path.resolve(root, dist),\n);",
    ],
    [
      "an options object",
      "await deployStaticWebsite(client, workspaceId, name, distDir, {\n  onProgress,\n});",
    ],
    [
      "an undefined fifth argument",
      "await deployStaticWebsite(client, workspaceId, name, distDir, undefined);",
    ],
    [
      "a fifth argument only in a comment",
      "// deployStaticWebsite(client, workspaceId, name, distDir, true)\n",
    ],
    [
      "a parenthesized options object",
      "await deployStaticWebsite(client, workspaceId, name, distDir, ({ onProgress }));",
    ],
    [
      "an options object after a comment",
      "await deployStaticWebsite(client, workspaceId, name, distDir, /* options */ { onProgress });",
    ],
    [
      "an options object with a type assertion",
      "await deployStaticWebsite(client, workspaceId, name, distDir, { onProgress } as Options);",
    ],
    [
      "five parameters of its own declaration",
      "function deployStaticWebsite(a, b, c, d, e) {\n  return [a, b, c, d, e];\n}",
    ],
    [
      "an options object checked with satisfies",
      "await deployStaticWebsite(client, workspaceId, name, distDir, { onProgress } satisfies Options);",
    ],
    [
      "an options object, called as a namespace member",
      'import * as cli from "@tailor-platform/sdk/cli";\nawait cli.deployStaticWebsite(client, ws, name, dist, { onProgress });',
    ],
    [
      "an options object, through a renaming destructure of import()",
      'const { deployStaticWebsite: publish } = await import("@tailor-platform/sdk/cli");\nawait publish(client, ws, name, dist, { onProgress });',
    ],
    [
      "an options object, through a parameter of the same name",
      "export function publish(deployStaticWebsite: Deploy) {\n  return deployStaticWebsite(client, ws, name, dist, { onProgress });\n}",
    ],
    [
      "an options object, through an arrow function parameter of the same name",
      "export const publish = deployStaticWebsite => deployStaticWebsite(client, ws, name, dist, { onProgress });",
    ],
    [
      "an options object, through an optional parameter of the same name",
      "export function publish(deployStaticWebsite?: Deploy) {\n  return deployStaticWebsite?.(client, ws, name, dist, { onProgress });\n}",
    ],
    [
      "the type of a namespace member",
      'import * as cli from "@tailor-platform/sdk/cli";\ntype Options = Parameters<typeof cli.deployStaticWebsite>[4];',
    ],
    [
      "a variable of its own named deployStaticWebsite",
      "const deployStaticWebsite = createDeployer();",
    ],
    [
      "five arguments of another function",
      `${FOUR_ARGUMENTS}await publishSite(client, ws, name, dist, true);`,
    ],
    [
      "five arguments of another function an import renames",
      `import { deployOther as publish } from "./sdk";\n${FOUR_ARGUMENTS}await publish(client, ws, name, dist, true);`,
    ],
    [
      "five arguments of another function a destructure renames",
      `const { deployOther: publish } = sdk;\n${FOUR_ARGUMENTS}await publish(client, ws, name, dist, true);`,
    ],
    [
      "five arguments of another function through a subscript",
      `${FOUR_ARGUMENTS}await cli["deployOther"](client, ws, name, dist, true);`,
    ],
    ["another member read without a call", `${FOUR_ARGUMENTS}const publish = cli.publishSite;`],
    [
      "its type only",
      'import { deployStaticWebsite } from "@tailor-platform/sdk/cli";\nlet publish: typeof deployStaticWebsite;',
    ],
  ])("does not flag a call with %s", async (_name, source) => {
    expect(await reportedFiles(`${source}\n`)).toEqual([]);
  });

  test("flags a call in an .mjs file", async () => {
    expect(
      await reportedFiles(
        "await deployStaticWebsite(client, workspaceId, name, distDir, true);\n",
        "scripts/publish.mjs",
      ),
    ).toEqual(["scripts/publish.mjs"]);
  });

  test.each([
    [
      "re-exports it under another name",
      'export { deployStaticWebsite as publish } from "@tailor-platform/sdk/cli";',
    ],
    [
      "exports the name it imported it under",
      'import { deployStaticWebsite as publish } from "@tailor-platform/sdk/cli";\nexport { publish };',
    ],
    ["holds it in a variable", "const publish = deployStaticWebsite;"],
    ["passes it in a shorthand property", "register({ deployStaticWebsite });"],
    ["passes a namespace member on", "register(cli.deployStaticWebsite);"],
    ["reads it through a subscript", 'const publish = cli["deployStaticWebsite"];'],
    ["takes it as a parameter default", "export function publish(deploy = deployStaticWebsite) {}"],
    [
      "exports a name with a $ it imported it under",
      'import { deployStaticWebsite as $publish } from "@tailor-platform/sdk/cli";\nexport { $publish };',
    ],
  ])("flags a file that %s, whose calls it cannot see", async (_name, source) => {
    expect(await reportedFiles(`${source}\n`)).toEqual(["scripts/publish.ts"]);
  });

  test("reports one finding for a statement with two flagged calls", async () => {
    const { findings } = await reviewThroughRunner(
      "v3/cli-static-website-show-progress",
      "await Promise.all([\n  deployStaticWebsite(client, ws, a, distA, true),\n  deployStaticWebsite(client, ws, b, distB, true),\n]);\n",
      "scripts/publish.ts",
    );

    expect(findings).toEqual([expect.objectContaining({ line: 1 })]);
  });
});
