import { describe, expect, test } from "vitest";
import { reportedFiles as reportedFilesOf } from "./test-helpers/review-files";

const reportedFiles = (source: string): Promise<string[]> =>
  reportedFilesOf("v3/cli-static-website-show-progress", "scripts/publish.ts", source);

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
      'import { deployStaticWebsite as publish } from "@tailor-platform/sdk/cli";',
    ],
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
      "a fifth argument only in a comment",
      "// deployStaticWebsite(client, workspaceId, name, distDir, true)\n",
    ],
  ])("does not flag a call with %s", async (_name, source) => {
    expect(await reportedFiles(`${source}\n`)).toEqual([]);
  });
});
