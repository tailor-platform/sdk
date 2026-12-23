import { describe, expect, test } from "vitest";
import { createProject, runOnProject } from "./test-helpers/project";

const IMPORT = 'import { defineSchema } from "@tailor-platform/sdk/seed";\n';

describe("seed subpath review", () => {
  test("reports the generated schema files once per directory, and every other file", async () => {
    const project = createProject({
      "apps/a/seed/data/Order.schema.ts": IMPORT,
      "apps/a/seed/data/User.schema.ts": IMPORT,
      "apps/b/seed/data/Item.schema.ts": IMPORT,
      "scripts/seed.mjs": `import fs from "node:fs";\n${IMPORT}`,
      "scripts/template.ts": "export const template = `\n  ${IMPORT}`;\n".replace(
        "${IMPORT}",
        IMPORT,
      ),
      "seed/exec.mjs": 'const { validateSeedData } = await import("@tailor-platform/sdk/seed");\n',
      "scripts/migrated.ts": IMPORT.replace("sdk/seed", "sdk-plugin-seed/schema"),
      "docs/seed.md": IMPORT,
    });

    const result = await runOnProject(["v3/seed-subpath-to-plugin"], project);

    expect(result.filesModified).toEqual([]);
    const generated = (files: string) =>
      `${files} the removed \`@tailor-platform/sdk/seed\`. Do not edit generated files: run \`tailor generate\` with a \`@tailor-platform/sdk-plugin-seed\` that has the \`./schema\` entry.`;
    const written =
      "This names the removed `@tailor-platform/sdk/seed`. Import from `@tailor-platform/sdk-plugin-seed/schema` instead.";
    expect(result.llmReviews.flatMap((review) => review.findings ?? [])).toEqual([
      {
        file: "apps/a/seed/data/Order.schema.ts",
        line: 1,
        message: generated("2 generated `*.schema.ts` files in apps/a/seed/data import"),
        excerpt: IMPORT.trim(),
      },
      {
        file: "apps/b/seed/data/Item.schema.ts",
        line: 1,
        message: generated("1 generated `*.schema.ts` file in apps/b/seed/data imports"),
        excerpt: IMPORT.trim(),
      },
      { file: "scripts/seed.mjs", line: 2, message: written, excerpt: IMPORT.trim() },
      { file: "scripts/template.ts", line: 2, message: written, excerpt: IMPORT.trim() },
      {
        file: "seed/exec.mjs",
        line: 1,
        message:
          "This names the removed `@tailor-platform/sdk/seed`. Import from `@tailor-platform/sdk-plugin-seed/schema` instead, except for `validateSeedData`, `fillSeedData`, and `hookSeedRows`, which have no replacement import: run `tailor seed validate`, `tailor seed fill`, or `tailor seed apply`. Delete the file if it is the `exec.mjs` that seedPlugin generated before v2.",
        excerpt: 'const { validateSeedData } = await import("@tailor-platform/sdk/seed");',
      },
    ]);
  });

  test.each(["fillSeedData", "hookSeedRows"])(
    "names the commands that replace %s",
    async (name) => {
      const project = createProject({
        "scripts/seed.mjs": `import { ${name} } from "@tailor-platform/sdk/seed";\n`,
      });

      const result = await runOnProject(["v3/seed-subpath-to-plugin"], project);

      expect(result.llmReviews.flatMap((review) => review.findings ?? [])).toEqual([
        expect.objectContaining({ message: expect.stringContaining("`tailor seed fill`") }),
      ]);
    },
  );

  test("does not name the commands for a function with a similar name", async () => {
    const project = createProject({
      "scripts/seed.ts": `${IMPORT}function validateSeedDataLocally() {}\nfunction myfillSeedData() {}\n`,
    });

    const result = await runOnProject(["v3/seed-subpath-to-plugin"], project);

    expect(result.llmReviews.flatMap((review) => review.findings ?? [])).toEqual([
      expect.objectContaining({ message: expect.not.stringContaining("`tailor seed fill`") }),
    ]);
  });
});
