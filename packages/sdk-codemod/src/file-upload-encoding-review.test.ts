import { describe, expect, test } from "vitest";
import { reviewThroughRunner } from "./test-helpers/codemods";

const IMPORT = 'import { file } from "@tailor-platform/sdk/runtime";\n';

const review = async (source: string, relativePath = "resolvers/a.ts") =>
  (await reviewThroughRunner("v3/file-upload-encoding", source, relativePath)).findings;

describe("explicit file upload encoding review", () => {
  test("reports the first upload without an encoding in a file", async () => {
    expect(
      await review(
        `${IMPORT}await file.upload(ns, table, field, id, text, { encoding: "utf8" });\nexport const saved = {\n  first: await file.upload(ns, table, field, id, text),\n  second: await file.upload(ns, table, field, id, other),\n};\n`,
      ),
    ).toEqual([
      {
        file: "resolvers/a.ts",
        line: 4,
        message:
          "`upload` is used here without an `encoding` that the codemod can see, which v3 requires for a string. If this is the SDK's file upload and its data may be a string, pass `encoding`.",
        excerpt: "first: await file.upload(ns, table, field, id, text),",
      },
    ]);
  });

  test.each([
    "export async function uploadFile(data: string) {}\n",
    "export function uploadFile(data: string): Promise<void>;\n",
  ])("tells a generated upload helper from a hand-written one: %s", async (source) => {
    const [finding] = await review(source);

    expect(finding?.message).toBe(
      "This declares `uploadFile`. If `fileUtilsPlugin` generated this file, run `tailor generate` instead of editing it. Otherwise, if it uploads through the SDK, check that each upload in the file passes `encoding` for a string, which v3 requires.",
    );
  });

  test.each([
    ["options without encoding", "file.upload(ns, table, field, id, text, { contentType });"],
    ["options held elsewhere", "file.upload(ns, table, field, id, text, options);"],
    [
      "an encoding in another argument",
      'file.upload(ns, table, field, { encoding: "utf8" }, text);',
    ],
    ["a destructured upload", "const { upload } = file;"],
    ["the helper passed on", "retry({ uploadFile });"],
    ["the generated helper", "uploadFile(table, field, id, text);"],
    ["the helper under another name", 'import { uploadFile as send } from "./generated/files";'],
  ])("reports %s", async (_name, statement) => {
    expect((await review(`${IMPORT}${statement}\n`)).map(({ line }) => line)).toEqual([2]);
  });

  test.each([
    ["a literal encoding", 'file.upload(ns, table, field, id, text, { encoding: "utf8" });'],
    ["a shorthand encoding", "file.upload(ns, table, field, id, text, { encoding });"],
    [
      "the generated helper and its import",
      'import { uploadFile } from "./generated/files";\nuploadFile(table, field, id, text, { encoding: "utf8" });',
    ],
    ["comments and strings that say upload", '// upload\nexport const label = "upload";'],
  ])("reports nothing for %s", async (_name, statement) => {
    expect(await review(`${IMPORT}${statement}\n`)).toEqual([]);
  });
});
