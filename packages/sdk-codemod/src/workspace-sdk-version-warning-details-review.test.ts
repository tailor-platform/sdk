import * as fs from "node:fs";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { describe, expect, test } from "vitest";
import { allCodemods } from "./registry";
import { runCodemods } from "./runner";

const codemod = allCodemods.find(({ id }) => id === "v3/workspace-sdk-version-warning-details")!;

async function reviewedFiles(source: string) {
  using tmp = tempDir("workspace-sdk-version-warning-details-");
  await fs.promises.writeFile(path.join(tmp.dir, "deploy.ts"), source, "utf-8");
  const result = await runCodemods([{ codemod, scriptPath: undefined }], tmp.dir, false);
  return result.llmReviews.flatMap((review) => review.files);
}

describe("workspaceSdkVersionNotRecorded details review", () => {
  test.each([
    [
      "narrows a deploy warning by its type",
      [
        'import { deploy } from "@tailor-platform/sdk/cli";',
        "const result = await deploy({ confirm: () => true });",
        "for (const warning of result.warnings ?? []) {",
        '  if (warning.type === "workspaceSdkVersionNotRecorded") console.error(warning.details);',
        "}",
      ],
    ],
    [
      "reads details from every deploy warning",
      [
        'import { deploy } from "@tailor-platform/sdk/cli";',
        "const result = await deploy({ confirm: () => true });",
        "for (const warning of result.warnings ?? []) {",
        '  if ("details" in warning) console.error(warning.details);',
        "}",
      ],
    ],
    [
      "reads details from a failure's context.warnings",
      [
        'import { deploy, errorToJson } from "@tailor-platform/sdk/cli";',
        "try {",
        "  await deploy({ confirm: () => true });",
        "} catch (error) {",
        "  const warnings = errorToJson(error).error.context?.warnings as { details?: string }[];",
        "  for (const warning of warnings ?? []) console.error(warning.details);",
        "}",
      ],
    ],
  ])("flags a file that %s", async (_name, lines) => {
    expect(await reviewedFiles(lines.join("\n"))).toEqual(["deploy.ts"]);
  });

  test("leaves a file that reads details of something other than warnings", async () => {
    expect(
      await reviewedFiles(
        'export const details = { message: "x" };\nconsole.log(details.message);',
      ),
    ).toEqual([]);
  });
});
