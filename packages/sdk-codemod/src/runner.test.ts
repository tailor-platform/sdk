import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "pathe";
import { aroundEach, describe, expect, test, vi } from "vitest";
import { allCodemods } from "./registry";
import { runCodemods } from "./runner";
import { runnableCodemod } from "./test-helpers/codemods";
import { countChildNodes } from "./test-helpers/sg-node";
import type { CodemodPackage } from "./types";

type TestCodemodExtra = Pick<
  CodemodPackage,
  | "sourceStringLegacyPatterns"
  | "sourceTextLegacyPatterns"
  | "suspiciousPatterns"
  | "sourceStringSuspiciousPatterns"
  | "jsonStringSuspiciousPatterns"
  | "prompt"
  | "reviewSupersededBy"
>;

/**
 * Create a temporary directory with a test file for codemod testing.
 * @param fileName - Name of the test file
 * @param content - Content of the test file
 * @returns Object with tmpDir path and absolute file path
 */
async function createTestProject(
  fileName: string,
  content: string,
): Promise<{ tmpDir: string; filePath: string }> {
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "runner-test-"));
  const filePath = path.join(tmpDir, fileName);
  await fs.promises.writeFile(filePath, content, "utf-8");
  return { tmpDir, filePath };
}

function makeCodemod(
  id: string,
  scriptPath?: string,
  filePatterns?: string[],
  legacyPatterns?: Array<string | string[]>,
  extra?: TestCodemodExtra,
): CodemodPackage {
  return {
    id,
    name: id,
    description: `Test codemod ${id}`,
    since: "1.0.0",
    until: "2.0.0",
    scriptPath,
    filePatterns,
    legacyPatterns,
    ...extra,
  };
}

describe("runCodemods", () => {
  let tmpDir: string;

  aroundEach(async (runTest) => {
    await runTest();
    if (tmpDir) {
      await fs.promises.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test.each([
    'import { file } from "@tailor-platform/sdk/runtime"; await file.upload(ns, table, field, id, text);',
    'import { file as storage } from "@tailor-platform/sdk/runtime"; await storage.upload(ns, table, field, id, text);',
    'import { file } from "@tailor-platform/sdk/runtime"; const { upload } = file; await upload(ns, table, field, id, text);',
    'import { uploadFile } from "./generated/files"; await uploadFile(table, field, id, text);',
  ])("flags string file uploads for encoding review: %s", async (source) => {
    const codemod = allCodemods.find((entry) => entry.id === "v3/file-upload-encoding");
    if (!codemod) throw new Error("file upload encoding migration missing");
    const { tmpDir: dir } = await createTestProject("upload.ts", source);
    tmpDir = dir;

    const result = await runCodemods([{ codemod }], dir, true);

    expect(result.changed).toBe(false);
    expect(result.llmReviews).toEqual([
      { codemodId: codemod.id, prompt: codemod.prompt, files: ["upload.ts"] },
    ]);
  });

  test.each([
    [
      "define-generators-to-plugins",
      'import { defineGenerators as makeGenerators } from "@tailor-platform/sdk"; export const generators = makeGenerators(["@tailor-platform/kysely-type", {}]);',
    ],
    ["plugin-export-name-normalize", "export const generators = definePlugins();"],
    [
      "plugin-export-name-normalize",
      'import { generators } from "./plugin-helper"; export { generators };',
    ],
    [
      "plugin-export-name-normalize",
      'import * as config from "./tailor.config"; console.log(config.generator);',
    ],
    [
      "plugin-export-name-normalize",
      'const config = await import("./tailor.config"); console.log(config.generators);',
    ],
    [
      "plugin-export-name-normalize",
      "const makePlugins = definePlugins; export const generators = makePlugins();",
    ],
    [
      "plugin-export-name-normalize",
      "const registered = definePlugins(); export const generators = registered;",
    ],
    ["plugin-export-name-normalize", 'export * from "./helpers";'],
    [
      "plugin-export-name-normalize",
      'import { definePlugins as makePlugins } from "@tailor-platform/sdk"; export const generators = makePlugins();',
    ],
    [
      "plugin-export-name-normalize",
      'import * as sdk from "@tailor-platform/sdk"; export const generators = sdk.definePlugins();',
    ],
    ["plugin-export-name-normalize", 'export { generators } from "./helpers";'],
    [
      "define-generators-to-plugins",
      'import { defineGenerators } from "@tailor-platform/sdk"; export const plugins = defineGenerators(["custom-plugin", {}]);',
    ],
    ["plugin-export-name-normalize", 'export { generator } from "./tailor.config";'],
    ["plugin-export-name-normalize", 'export { generators as legacy } from "./tailor.config.mts";'],
    ["plugin-export-name-normalize", "export const generators = [myPlugin()] as const;"],
    ["plugin-export-name-normalize", "export const generators = [myPlugin()] satisfies Plugin[];"],
    ["plugin-export-name-normalize", "export const generators = (definePlugins());"],
    ["plugin-export-name-normalize", "export const generators = <Plugin[]>[myPlugin()];"],
    ["plugin-export-name-normalize", "export const generators = [myPlugin()];"],
    ["plugin-export-name-normalize", "export const plugins2 = [myPlugin()];"],
    [
      "plugin-export-name-normalize",
      "const plugins = []; export let generators\n = definePlugins();",
    ],
    ["plugin-export-name-normalize", "const generators = definePlugins(); export { generators };"],
    ["plugin-export-name-normalize", 'import { generator } from "./tailor.config.mts";'],
    ["plugin-export-name-normalize", 'import { generators } from "./tailor.config.cts";'],
    [
      "define-generators-to-plugins",
      'import { defineGenerators } from "@tailor-platform/sdk"; export const dbGenerators = defineGenerators(); export const enumGenerators = defineGenerators();',
    ],
    [
      "define-generators-to-plugins",
      'import { defineGenerators } from "@tailor-platform/sdk"; const generators = defineGenerators(); export { generators };',
    ],
  ])("reports manual migration for %s: %s", async (name, source) => {
    using _stderrSpy = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const { tmpDir: dir } = await createTestProject("tailor.config.ts", source);
    tmpDir = dir;
    const result = await runCodemods([runnableCodemod(`v2/${name}`)], dir, true);
    expect(result.warnings.length + result.llmReviews.length).toBeGreaterThan(0);
  });

  test.each([
    'import { defineAuth } from "@tailor-platform/sdk"; export const auth = defineAuth("auth", {});',
    'import { defineAuth as makeAuth } from "@tailor-platform/sdk"; export const auth = makeAuth("auth", {});',
    'import * as sdk from "@tailor-platform/sdk"; export const auth = sdk.defineAuth("auth", {});',
    "export const plugins = definePlugins();",
    "const generators = definePlugins(); export { generators as plugins };",
    "export const generators = definePlugins(); export { generators as plugins };",
    "export const plugins = [myPlugin()];",
    "function local() { const generators = definePlugins(); return generators; }",
  ])("does not report canonical or unexported plugin bindings: %s", async (source) => {
    const { tmpDir: dir } = await createTestProject("tailor.config.ts", source);
    tmpDir = dir;
    const result = await runCodemods(
      [runnableCodemod("v2/plugin-export-name-normalize")],
      dir,
      true,
    );
    expect(result.warnings).toEqual([]);
    expect(result.llmReviews).toEqual([]);
  });

  test.each([true, false])(
    "migrates imports visited before their config in chained conversion (dryRun: %s)",
    async (dryRun) => {
      using _stderrSpy = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      const { tmpDir: dir } = await createTestProject(
        "tailor.config.ts",
        'import { defineGenerators } from "@tailor-platform/sdk"; export const generator = defineGenerators();',
      );
      tmpDir = dir;
      await fs.promises.writeFile(
        path.join(dir, "a-consumer.ts"),
        'import { generator } from "./tailor.config";',
      );
      const codemods = ["define-generators-to-plugins", "plugin-export-name-normalize"].map(
        (name) => runnableCodemod(`v2/${name}`),
      );
      const result = await runCodemods(codemods, dir, dryRun);
      expect(result.filesModified).toContain(path.join(dir, "a-consumer.ts"));
    },
  );

  test.each(['export * from "./tailor.config";', 'export * as config from "./tailor.config";'])(
    "reports indirect consumer re-exports: %s",
    async (source) => {
      const { tmpDir: dir } = await createTestProject("consumer.ts", source);
      tmpDir = dir;
      const result = await runCodemods(
        [runnableCodemod("v2/plugin-export-name-normalize")],
        dir,
        true,
      );
      expect(result.llmReviews.some((review) => review.files.includes("consumer.ts"))).toBe(true);
    },
  );

  test("passes the absolute target directory to transforms and detectors", async () => {
    const { tmpDir: dir } = await createTestProject("config.ts", "const target = null;\n");
    tmpDir = dir;
    const scriptPath = path.join(dir, "probe.mjs");
    await fs.promises.writeFile(
      scriptPath,
      `export default function transform(source, filePath, targetPath) {
        return source.replace("null", JSON.stringify(targetPath));
      }
      export function reviewFindings(source, filePath, relativePath, targetPath) {
        return [{ file: relativePath, line: 1, message: targetPath, excerpt: "" }];
      }`,
      "utf-8",
    );
    const codemod = makeCodemod("test/target", scriptPath, ["**/*.ts"], undefined, {
      prompt: "Review.",
    });

    const result = await runCodemods(
      [{ codemod, scriptPath }],
      path.relative(process.cwd(), dir),
      false,
    );

    expect(await fs.promises.readFile(path.join(dir, "config.ts"), "utf-8")).toBe(
      `const target = ${JSON.stringify(dir)};\n`,
    );
    expect(result.llmReviews[0]?.findings?.[0]?.message).toBe(dir);
  });

  describe("chained transforms in dry-run", () => {
    // Transform A: renames "oldFunc" → "midFunc"
    const transformAPath = path.join(os.tmpdir(), "transform-a.ts");
    // Transform B: renames "midFunc" → "newFunc" (depends on A's output)
    const transformBPath = path.join(os.tmpdir(), "transform-b.ts");

    aroundEach(async (runTest) => {
      await fs.promises.writeFile(
        transformAPath,
        `export default function transformA(source) {
          if (!source.includes("oldFunc")) return null;
          return source.replace(/\\boldFunc\\b/g, "midFunc");
        }`,
        "utf-8",
      );
      await fs.promises.writeFile(
        transformBPath,
        `export default function transformB(source) {
          if (!source.includes("midFunc")) return null;
          return source.replace(/\\bmidFunc\\b/g, "newFunc");
        }`,
        "utf-8",
      );
      await runTest();
      await fs.promises.rm(transformAPath, { force: true });
      await fs.promises.rm(transformBPath, { force: true });
    });

    test("should chain transforms so B sees A's output in dry-run", async () => {
      const { tmpDir: dir } = await createTestProject("test.ts", 'const oldFunc = "hello";');
      tmpDir = dir;

      // Suppress stderr (diff output) during test
      using _stderrSpy = vi.spyOn(process.stderr, "write").mockReturnValue(true);

      const result = await runCodemods(
        [
          { codemod: makeCodemod("test/a", transformAPath), scriptPath: transformAPath },
          { codemod: makeCodemod("test/b", transformBPath), scriptPath: transformBPath },
        ],
        tmpDir,
        true, // dry-run
      );

      // Both transforms should have applied (B saw A's "midFunc" output)
      expect(result.changed).toBe(true);
      expect(result.filesModified).toHaveLength(1);

      // Original file should be unchanged (dry-run)
      const onDisk = await fs.promises.readFile(path.join(tmpDir, "test.ts"), "utf-8");
      expect(onDisk).toBe('const oldFunc = "hello";');
    });

    test("should produce diff showing final result (oldFunc → newFunc) in dry-run", async () => {
      const { tmpDir: dir } = await createTestProject("test.ts", 'const oldFunc = "hello";');
      tmpDir = dir;

      const stderrOutput: string[] = [];
      using _stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
        stderrOutput.push(String(chunk));
        return true;
      });

      await runCodemods(
        [
          { codemod: makeCodemod("test/a", transformAPath), scriptPath: transformAPath },
          { codemod: makeCodemod("test/b", transformBPath), scriptPath: transformBPath },
        ],
        tmpDir,
        true,
      );

      const output = stderrOutput.join("");
      // Diff should show oldFunc → newFunc (the chained result), NOT oldFunc → midFunc
      expect(output).toContain("-const oldFunc");
      expect(output).toContain("+const newFunc");
      expect(output).not.toContain("midFunc");
    });

    test("should write final chained result in non-dry-run", async () => {
      const { tmpDir: dir, filePath } = await createTestProject(
        "test.ts",
        'const oldFunc = "hello";',
      );
      tmpDir = dir;

      await runCodemods(
        [
          { codemod: makeCodemod("test/a", transformAPath), scriptPath: transformAPath },
          { codemod: makeCodemod("test/b", transformBPath), scriptPath: transformBPath },
        ],
        tmpDir,
        false, // actual run
      );

      const result = await fs.promises.readFile(filePath, "utf-8");
      expect(result).toBe('const newFunc = "hello";');
    });

    test("should skip transform B if A produces no match for B", async () => {
      const { tmpDir: dir } = await createTestProject("test.ts", 'const something = "hello";');
      tmpDir = dir;

      const result = await runCodemods(
        [
          { codemod: makeCodemod("test/a", transformAPath), scriptPath: transformAPath },
          { codemod: makeCodemod("test/b", transformBPath), scriptPath: transformBPath },
        ],
        tmpDir,
        true,
      );

      // Neither transform matches → no changes
      expect(result.changed).toBe(false);
      expect(result.filesModified).toHaveLength(0);
    });
  });

  describe("review detection across chained transforms", () => {
    const detectLegacyKeyPath = path.join(os.tmpdir(), "transform-detect-legacy-key.ts");
    const detectNewKeyPath = path.join(os.tmpdir(), "transform-detect-new-key.ts");
    const renameLegacyKeyPath = path.join(os.tmpdir(), "transform-rename-legacy-key.ts");
    const selfFixLegacyKeyPath = path.join(os.tmpdir(), "transform-self-fix-legacy-key.ts");

    function detectorScript(key: string): string {
      return `export default function transform() {
          return null;
        }
        export function reviewFindings(source, _filePath, relativePath) {
          return source.split("\\n").flatMap((lineText, index) =>
            lineText.includes("${key}:")
              ? [{
                  file: relativePath,
                  line: index + 1,
                  message: "Review ${key} usage.",
                  excerpt: lineText.trim(),
                }]
              : [],
          );
        }`;
    }

    aroundEach(async (runTest) => {
      await fs.promises.writeFile(detectLegacyKeyPath, detectorScript("legacyKey"), "utf-8");
      await fs.promises.writeFile(detectNewKeyPath, detectorScript("newKey"), "utf-8");
      await fs.promises.writeFile(
        renameLegacyKeyPath,
        `export default function transform(source) {
          if (!source.includes("legacyKey:")) return null;
          return source.replaceAll("legacyKey:", "newKey:");
        }`,
        "utf-8",
      );
      await fs.promises.writeFile(
        selfFixLegacyKeyPath,
        `export default function transform(source) {
          if (!source.includes("legacyKey:")) return null;
          return source.replaceAll("legacyKey:", "newKey:");
        }
        export function reviewFindings(source, _filePath, relativePath) {
          return source.includes("legacyKey:")
            ? [{ file: relativePath, line: 1, message: "Review legacyKey usage.", excerpt: "legacyKey" }]
            : [];
        }`,
        "utf-8",
      );
      await runTest();
      await fs.promises.rm(detectLegacyKeyPath, { force: true });
      await fs.promises.rm(detectNewKeyPath, { force: true });
      await fs.promises.rm(renameLegacyKeyPath, { force: true });
      await fs.promises.rm(selfFixLegacyKeyPath, { force: true });
    });

    test("keeps an earlier detector's findings when a later transform rewrites the key", async () => {
      const { tmpDir: dir } = await createTestProject(
        "model.ts",
        'const config = { legacyKey: "user" };\n',
      );
      tmpDir = dir;

      const result = await runCodemods(
        [
          {
            codemod: makeCodemod("test/detect", detectLegacyKeyPath, ["**/*.ts"], undefined, {
              prompt: "Review remaining legacyKey usages.",
            }),
            scriptPath: detectLegacyKeyPath,
          },
          {
            codemod: makeCodemod("test/rename", renameLegacyKeyPath, ["**/*.ts"]),
            scriptPath: renameLegacyKeyPath,
          },
        ],
        dir,
        false,
      );

      const onDisk = await fs.promises.readFile(path.join(dir, "model.ts"), "utf-8");
      expect(onDisk).toBe('const config = { newKey: "user" };\n');
      expect(result.llmReviews).toEqual([
        {
          codemodId: "test/detect",
          prompt: "Review remaining legacyKey usages.",
          files: ["model.ts"],
          findings: [
            {
              file: "model.ts",
              line: 1,
              message: "Review legacyKey usage.",
              excerpt: 'const config = { legacyKey: "user" };',
            },
          ],
        },
      ]);
    });

    test("keeps an earlier suspicious-pattern match when a later transform rewrites the key", async () => {
      const { tmpDir: dir } = await createTestProject(
        "model.ts",
        "const config = { legacyKey: value };\n",
      );
      tmpDir = dir;

      const result = await runCodemods(
        [
          {
            codemod: makeCodemod("test/suspicious", undefined, ["**/*.ts"], undefined, {
              suspiciousPatterns: ["legacyKey"],
              prompt: "Review remaining legacyKey usages.",
            }),
          },
          {
            codemod: makeCodemod("test/rename", renameLegacyKeyPath, ["**/*.ts"]),
            scriptPath: renameLegacyKeyPath,
          },
        ],
        dir,
        false,
      );

      expect(result.llmReviews).toEqual([
        {
          codemodId: "test/suspicious",
          prompt: "Review remaining legacyKey usages.",
          files: ["model.ts"],
        },
      ]);
    });

    test("remaps finding lines to the final file when a later transform shifts lines", async () => {
      const prependLinesPath = path.join(os.tmpdir(), "transform-prepend-lines.ts");
      await fs.promises.writeFile(
        prependLinesPath,
        `export default function transform(source) {
          if (!source.includes("legacyKey:")) return null;
          return "const inserted = 1;\\nconst inserted2 = 2;\\n" + source;
        }`,
        "utf-8",
      );
      try {
        const { tmpDir: dir } = await createTestProject(
          "model.ts",
          'const config = { legacyKey: "user" };\n',
        );
        tmpDir = dir;

        const result = await runCodemods(
          [
            {
              codemod: makeCodemod("test/detect", detectLegacyKeyPath, ["**/*.ts"], undefined, {
                prompt: "Review remaining legacyKey usages.",
              }),
              scriptPath: detectLegacyKeyPath,
            },
            {
              codemod: makeCodemod("test/prepend", prependLinesPath, ["**/*.ts"]),
              scriptPath: prependLinesPath,
            },
          ],
          dir,
          false,
        );

        expect(result.llmReviews).toEqual([
          expect.objectContaining({
            codemodId: "test/detect",
            findings: [
              {
                file: "model.ts",
                line: 3,
                message: "Review legacyKey usage.",
                excerpt: 'const config = { legacyKey: "user" };',
              },
            ],
          }),
        ]);
      } finally {
        await fs.promises.rm(prependLinesPath, { force: true });
      }
    });

    test("keeps a finding's relative position inside a multi-line rewrite hunk", async () => {
      const rewriteBlockPath = path.join(os.tmpdir(), "transform-rewrite-block.ts");
      await fs.promises.writeFile(
        rewriteBlockPath,
        `export default function transform(source) {
          if (!source.includes("legacyKey:")) return null;
          return source.replaceAll('"x"', '"y"').replaceAll("legacyKey:", "newKey:");
        }`,
        "utf-8",
      );
      try {
        const { tmpDir: dir } = await createTestProject(
          "model.ts",
          [
            "const a = 1;",
            'const pad1 = "x";',
            'const config = { legacyKey: "user" };',
            'const pad2 = "x";',
            "const b = 2;",
            "",
          ].join("\n"),
        );
        tmpDir = dir;

        const result = await runCodemods(
          [
            {
              codemod: makeCodemod("test/detect", detectLegacyKeyPath, ["**/*.ts"], undefined, {
                prompt: "Review remaining legacyKey usages.",
              }),
              scriptPath: detectLegacyKeyPath,
            },
            {
              codemod: makeCodemod("test/rewrite-block", rewriteBlockPath, ["**/*.ts"]),
              scriptPath: rewriteBlockPath,
            },
          ],
          dir,
          false,
        );

        expect(result.llmReviews).toEqual([
          expect.objectContaining({
            codemodId: "test/detect",
            findings: [
              expect.objectContaining({
                file: "model.ts",
                line: 3,
              }),
            ],
          }),
        ]);
      } finally {
        await fs.promises.rm(rewriteBlockPath, { force: true });
      }
    });

    test("clamps a remapped finding line when a later transform deletes trailing lines", async () => {
      const deleteKeyLinePath = path.join(os.tmpdir(), "transform-delete-key-line.ts");
      await fs.promises.writeFile(
        deleteKeyLinePath,
        `export default function transform(source) {
          if (!source.includes("legacyKey:")) return null;
          return source
            .split("\\n")
            .filter((lineText) => !lineText.includes("legacyKey:"))
            .join("\\n");
        }`,
        "utf-8",
      );
      try {
        const { tmpDir: dir } = await createTestProject(
          "model.ts",
          'const a = 1;\nconst config = { legacyKey: "user" };\n',
        );
        tmpDir = dir;

        const result = await runCodemods(
          [
            {
              codemod: makeCodemod("test/detect", detectLegacyKeyPath, ["**/*.ts"], undefined, {
                prompt: "Review remaining legacyKey usages.",
              }),
              scriptPath: detectLegacyKeyPath,
            },
            {
              codemod: makeCodemod("test/delete-line", deleteKeyLinePath, ["**/*.ts"]),
              scriptPath: deleteKeyLinePath,
            },
          ],
          dir,
          false,
        );

        expect(result.llmReviews).toEqual([
          expect.objectContaining({
            codemodId: "test/detect",
            findings: [
              expect.objectContaining({
                file: "model.ts",
                line: 1,
              }),
            ],
          }),
        ]);
      } finally {
        await fs.promises.rm(deleteKeyLinePath, { force: true });
      }
    });

    test("runs a codemod's detector on its own transform's output", async () => {
      const { tmpDir: dir } = await createTestProject(
        "model.ts",
        'const config = { legacyKey: "user" };\n',
      );
      tmpDir = dir;

      const result = await runCodemods(
        [
          {
            codemod: makeCodemod("test/self-fix", selfFixLegacyKeyPath, ["**/*.ts"], undefined, {
              prompt: "Review remaining legacyKey usages.",
            }),
            scriptPath: selfFixLegacyKeyPath,
          },
        ],
        dir,
        false,
      );

      expect(result.llmReviews).toEqual([]);
    });

    test("runs a codemod's before-transform detector on its own transform's input", async () => {
      const renameOldKeyPath = path.join(os.tmpdir(), "transform-rename-old-key.ts");
      const reviewInputPath = path.join(os.tmpdir(), "transform-review-input.ts");
      await fs.promises.writeFile(
        renameOldKeyPath,
        `export default function transform(source) {
          if (!source.includes("oldKey:")) return null;
          return source.replaceAll("oldKey:", "legacyKey:");
        }`,
        "utf-8",
      );
      await fs.promises.writeFile(
        reviewInputPath,
        `export default function transform(source) {
          if (!source.includes("legacyKey:")) return null;
          return "const inserted = 1;\\n" + source.replaceAll("legacyKey:", "newKey:");
        }
        export function reviewFindingsBeforeTransform(source, _filePath, relativePath) {
          return source.split("\\n").flatMap((lineText, index) =>
            lineText.includes("legacyKey:")
              ? [{ file: relativePath, line: index + 1, message: "Review legacyKey usage.", excerpt: lineText.trim() }]
              : [],
          );
        }`,
        "utf-8",
      );
      try {
        const { tmpDir: dir } = await createTestProject(
          "model.ts",
          'const a = 1;\nconst config = { oldKey: "user" };\n',
        );
        tmpDir = dir;

        const result = await runCodemods(
          [
            {
              codemod: makeCodemod("test/rename-old", renameOldKeyPath, ["**/*.ts"]),
              scriptPath: renameOldKeyPath,
            },
            {
              codemod: makeCodemod("test/review-input", reviewInputPath, ["**/*.ts"], undefined, {
                prompt: "Review legacyKey usages.",
              }),
              scriptPath: reviewInputPath,
            },
          ],
          dir,
          false,
        );

        expect(result.llmReviews).toEqual([
          {
            codemodId: "test/review-input",
            prompt: "Review legacyKey usages.",
            files: ["model.ts"],
            findings: [
              {
                file: "model.ts",
                line: 3,
                message: "Review legacyKey usage.",
                excerpt: 'const config = { legacyKey: "user" };',
              },
            ],
          },
        ]);
      } finally {
        await fs.promises.rm(renameOldKeyPath, { force: true });
        await fs.promises.rm(reviewInputPath, { force: true });
      }
    });

    test("runs a later detector on earlier transforms' output", async () => {
      const { tmpDir: dir } = await createTestProject(
        "model.ts",
        'const config = { legacyKey: "user" };\n',
      );
      tmpDir = dir;

      const result = await runCodemods(
        [
          {
            codemod: makeCodemod("test/rename", renameLegacyKeyPath, ["**/*.ts"]),
            scriptPath: renameLegacyKeyPath,
          },
          {
            codemod: makeCodemod("test/detect-new", detectNewKeyPath, ["**/*.ts"], undefined, {
              prompt: "Review remaining newKey usages.",
            }),
            scriptPath: detectNewKeyPath,
          },
        ],
        dir,
        false,
      );

      expect(result.llmReviews).toEqual([
        {
          codemodId: "test/detect-new",
          prompt: "Review remaining newKey usages.",
          files: ["model.ts"],
          findings: [
            {
              file: "model.ts",
              line: 1,
              message: "Review newKey usage.",
              excerpt: 'const config = { newKey: "user" };',
            },
          ],
        },
      ]);
    });
  });

  describe("filePatterns filtering", () => {
    const transformPath = path.join(os.tmpdir(), "transform-upper.ts");
    const throwingTransformPath = path.join(os.tmpdir(), "transform-throw.ts");

    aroundEach(async (runTest) => {
      await fs.promises.writeFile(
        transformPath,
        `export default function transform(source) {
          return source.toUpperCase();
        }`,
        "utf-8",
      );
      await fs.promises.writeFile(
        throwingTransformPath,
        `export default function transform() {
          throw new Error("nonmatching transform should not run");
        }`,
        "utf-8",
      );
      await runTest();
      await fs.promises.rm(transformPath, { force: true });
      await fs.promises.rm(throwingTransformPath, { force: true });
    });

    test("should only apply transform to files matching filePatterns", async () => {
      const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "runner-pattern-test-"));
      tmpDir = dir;
      await fs.promises.writeFile(path.join(dir, "config.ts"), "hello", "utf-8");
      await fs.promises.writeFile(path.join(dir, "data.json"), "world", "utf-8");
      using readFileSpy = vi.spyOn(fs.promises, "readFile");

      const result = await runCodemods(
        [
          {
            codemod: makeCodemod("test/upper", transformPath, ["**/*.json"]),
            scriptPath: transformPath,
          },
        ],
        dir,
        false,
      );

      // Only JSON file should be modified
      expect(result.filesModified).toHaveLength(1);
      expect(result.filesModified[0]).toContain("data.json");
      expect(readFileSpy).not.toHaveBeenCalledWith(path.join(dir, "config.ts"), "utf-8");

      // TS file should be unchanged
      const tsContent = await fs.promises.readFile(path.join(dir, "config.ts"), "utf-8");
      expect(tsContent).toBe("hello");

      // JSON file should be uppercased
      const jsonContent = await fs.promises.readFile(path.join(dir, "data.json"), "utf-8");
      expect(jsonContent).toBe("WORLD");
    });

    test("should not run transforms whose filePatterns do not match a matched file", async () => {
      const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "runner-pattern-test-"));
      tmpDir = dir;
      await fs.promises.writeFile(path.join(dir, "data.json"), "world", "utf-8");

      const result = await runCodemods(
        [
          {
            codemod: makeCodemod("test/upper", transformPath, ["**/*.json"]),
            scriptPath: transformPath,
          },
          {
            codemod: makeCodemod("test/throw", throwingTransformPath, ["**/*.ts"]),
            scriptPath: throwingTransformPath,
          },
        ],
        dir,
        false,
      );

      expect(result.filesModified).toEqual([path.join(dir, "data.json")]);
      await expect(fs.promises.readFile(path.join(dir, "data.json"), "utf-8")).resolves.toBe(
        "WORLD",
      );
    });

    test("should apply transforms to matching files under dot directories", async () => {
      const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "runner-dot-test-"));
      tmpDir = dir;
      const workflowPath = path.join(dir, ".github/workflows/test.yml");
      await fs.promises.mkdir(path.dirname(workflowPath), { recursive: true });
      await fs.promises.writeFile(workflowPath, "hello", "utf-8");

      const result = await runCodemods(
        [
          {
            codemod: makeCodemod("test/upper", transformPath, ["**/*.yml"]),
            scriptPath: transformPath,
          },
        ],
        dir,
        false,
      );

      expect(result.filesModified).toEqual([workflowPath]);
      await expect(fs.promises.readFile(workflowPath, "utf-8")).resolves.toBe("HELLO");
    });

    test("should skip unapproved tool dot directories", async () => {
      const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "runner-dot-test-"));
      tmpDir = dir;
      const workflowPath = path.join(dir, ".github/workflows/test.yml");
      const agentPackagePath = path.join(dir, ".agent/worktrees/demo/package.json");
      const nextYamlPath = path.join(dir, ".next/cache/workflow.yml");
      await fs.promises.mkdir(path.dirname(workflowPath), { recursive: true });
      await fs.promises.mkdir(path.dirname(agentPackagePath), { recursive: true });
      await fs.promises.mkdir(path.dirname(nextYamlPath), { recursive: true });
      await fs.promises.writeFile(workflowPath, "hello", "utf-8");
      await fs.promises.writeFile(
        agentPackagePath,
        '{"scripts":{"deploy":"tailor apply"}}',
        "utf-8",
      );
      await fs.promises.writeFile(nextYamlPath, "hello", "utf-8");

      const result = await runCodemods(
        [
          {
            codemod: makeCodemod("test/upper", transformPath, ["**/*.yml", "**/package.json"]),
            scriptPath: transformPath,
          },
        ],
        dir,
        false,
      );

      expect(result.filesModified).toEqual([workflowPath]);
      await expect(fs.promises.readFile(workflowPath, "utf-8")).resolves.toBe("HELLO");
      await expect(fs.promises.readFile(agentPackagePath, "utf-8")).resolves.toBe(
        '{"scripts":{"deploy":"tailor apply"}}',
      );
      await expect(fs.promises.readFile(nextYamlPath, "utf-8")).resolves.toBe("hello");
    });
  });

  describe("legacy pattern warnings", () => {
    const partialTransformPath = path.join(os.tmpdir(), "transform-partial.ts");
    const renameBin = allCodemods.find((codemod) => codemod.id === "v2/rename-bin");
    if (!renameBin) throw new Error("rename-bin codemod missing");

    async function runWarningCase({
      fileName,
      source,
      codemod,
    }: {
      fileName: string;
      source: string;
      codemod: CodemodPackage;
    }) {
      const { tmpDir: dir } = await createTestProject(fileName, source);
      tmpDir = dir;
      const result = await runCodemods([{ codemod, scriptPath: codemod.scriptPath }], dir, true);
      return { dir, result };
    }

    aroundEach(async (runTest) => {
      await fs.promises.writeFile(
        partialTransformPath,
        `export default function transform(source) {
          return source.replaceAll("tailor crash-report", "tailor crashreport");
        }`,
        "utf-8",
      );
      await runTest();
      await fs.promises.rm(partialTransformPath, { force: true });
    });

    test("warns when legacy patterns remain after a partial migration", async () => {
      using _stderrSpy = vi.spyOn(process.stderr, "write").mockReturnValue(true);

      const { dir, result } = await runWarningCase({
        fileName: "README.md",
        source: "Run `tailor crash-report list`.\nRun tailor login --machineuser.\n",
        codemod: makeCodemod(
          "test/partial",
          partialTransformPath,
          ["**/*.md"],
          ["tailor crash-report", "--machineuser"],
        ),
      });

      expect(result.filesModified).toEqual([path.join(dir, "README.md")]);
      expect(result.warnings).toEqual([
        "README.md: contains --machineuser but was not migrated automatically (rule: test/partial). Manual migration may be needed.",
      ]);
    });

    test("ignores source comments, strings, and identifier substrings for legacy warnings", async () => {
      const { result } = await runWarningCase({
        fileName: "createContext.ts",
        source: [
          "// Matches SDK's unauthenticatedTailorUser.id",
          'const note = "TailorUser";',
          "const unauthenticatedTailorUserId = caller?.id;",
        ].join("\n"),
        codemod: makeCodemod(
          "test/principal",
          partialTransformPath,
          ["**/*.ts"],
          ["TailorUser", "unauthenticatedTailorUser"],
        ),
      });

      expect(result.warnings).toEqual([]);
    });

    test("ignores JSX text for legacy warnings in JavaScript files", async () => {
      const { result } = await runWarningCase({
        fileName: "docs.js",
        source: "export const docs = <p>package tailor-sdk is installed</p>;",
        codemod: makeCodemod("test/rename-bin", undefined, ["**/*.js"], ["tailor-sdk"]),
      });

      expect(result.warnings).toEqual([]);
    });

    test("keeps legacy warnings for source identifiers", async () => {
      const { result } = await runWarningCase({
        fileName: "resolver.ts",
        source: [
          'import type { TailorUser } from "@tailor-platform/sdk";',
          "const fallback = unauthenticatedTailorUser;",
        ].join("\n"),
        codemod: makeCodemod(
          "test/principal",
          partialTransformPath,
          ["**/*.ts"],
          ["TailorUser", "unauthenticatedTailorUser"],
        ),
      });

      expect(result.warnings).toEqual([
        "resolver.ts: contains TailorUser, unauthenticatedTailorUser but was not migrated automatically (rule: test/principal). Manual migration may be needed.",
      ]);
    });

    test("keeps legacy warnings for process.env bracket keys in source files", async () => {
      const { result } = await runWarningCase({
        fileName: "env.ts",
        source: [
          'const platformUrl = process.env["PLATFORM_URL"];',
          "const logLevel = process.env[`LOG_LEVEL`];",
          'const unrelated = "LOG_LEVEL";',
        ].join("\n"),
        codemod: makeCodemod(
          "test/env",
          partialTransformPath,
          ["**/*.ts"],
          ["PLATFORM_URL", "LOG_LEVEL"],
        ),
      });

      expect(result.warnings).toEqual([
        "env.ts: contains PLATFORM_URL, LOG_LEVEL but was not migrated automatically (rule: test/env). Manual migration may be needed.",
      ]);
    });

    test("keeps opt-in legacy warnings for source string fragments", async () => {
      const { result } = await runWarningCase({
        fileName: "env.ts",
        source: [
          'import { execSync } from "node:child_process";',
          'execSync("PLATFORM_URL=https://api.test LOG_LEVEL=DEBUG tailor-sdk login");',
          "// PLATFORM_URL in a comment stays ignored.",
        ].join("\n"),
        codemod: makeCodemod("test/env", partialTransformPath, ["**/*.ts"], [], {
          sourceStringLegacyPatterns: ["PLATFORM_URL", "LOG_LEVEL"],
        }),
      });

      expect(result.warnings).toEqual([
        "env.ts: contains PLATFORM_URL, LOG_LEVEL but was not migrated automatically (rule: test/env). Manual migration may be needed.",
      ]);
    });

    test("keeps source string residual checks inside each literal", async () => {
      const { result } = await runWarningCase({
        fileName: "commands.ts",
        source: [
          'const packageName = "tailor-sdk";',
          'const command = "deploy";',
          'spawn("tailor", ["--arg", "tailor-sdk deploy", "deploy"]);',
          'spawn("npx", ["@tailor-platform/sdk", "--arg", "tailor-sdk deploy", "deploy"]);',
        ].join("\n"),
        codemod: makeCodemod("test/rename-bin", partialTransformPath, ["**/*.ts"], [], {
          sourceStringLegacyPatterns: [/tailor-sdk(?=\s+deploy)/],
        }),
      });

      expect(result.warnings).toEqual([]);
    });

    test("keeps generic source string residual checks out of comments", async () => {
      const { result } = await runWarningCase({
        fileName: "env.ts",
        source: "// PLATFORM_URL is documented here\nconst value = 1;",
        codemod: makeCodemod("test/env", partialTransformPath, ["**/*.ts"], [], {
          sourceStringLegacyPatterns: ["PLATFORM_URL"],
        }),
      });

      expect(result.warnings).toEqual([]);
    });

    test("keeps escaped quoted Tailor values out of rename-bin residual warnings", async () => {
      const { result } = await runWarningCase({
        fileName: "commands.ts",
        source: 'const command = "tailor --arg \\"tailor-sdk deploy\\" deploy";',
        codemod: makeCodemod("test/rename-bin", partialTransformPath, ["**/*.ts"], [], {
          sourceStringLegacyPatterns: renameBin.sourceStringLegacyPatterns,
        }),
      });

      expect(result.warnings).toEqual([]);
    });

    test("keeps split Tailor option values out of rename-bin residual warnings", async () => {
      const { result } = await runWarningCase({
        fileName: "commands.ts",
        source:
          'spawn("tailor", ["tailordb", "migration", "generate", "--name", "tailor-sdk deploy"]);',
        codemod: makeCodemod("test/rename-bin", partialTransformPath, ["**/*.ts"], [], {
          sourceStringLegacyPatterns: renameBin.sourceStringLegacyPatterns,
        }),
      });

      expect(result.warnings).toEqual([]);
    });

    test("keeps shim and path Tailor option values out of rename-bin residual warnings", async () => {
      const { result } = await runWarningCase({
        fileName: "commands.ts",
        source: [
          'spawn("tailor.cmd", ["--arg", "tailor-sdk deploy", "deploy"]);',
          'spawn("./node_modules/.bin/tailor", ["--arg", "tailor-sdk deploy", "deploy"]);',
        ].join("\n"),
        codemod: makeCodemod("test/rename-bin", partialTransformPath, ["**/*.ts"], [], {
          sourceStringLegacyPatterns: renameBin.sourceStringLegacyPatterns,
        }),
      });

      expect(result.warnings).toEqual([]);
    });

    test("warns for split argv rename-bin residuals", async () => {
      const { result } = await runWarningCase({
        fileName: "commands.ts",
        source: [
          'spawn("tailor-sdk", ["apply"]);',
          'spawn("tailor-sdk", ["crash-report", "list"]);',
          'spawn("npx", ["-p", "@tailor-platform/sdk", "tailor-sdk", "crash-report"]);',
        ].join("\n"),
        codemod: makeCodemod("test/rename-bin", partialTransformPath, ["**/*.ts"], [], {
          sourceStringLegacyPatterns: renameBin.sourceStringLegacyPatterns,
        }),
      });

      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toContain("commands.ts: contains");
      expect(result.warnings[0]).toContain("rule: test/rename-bin");
    });

    test("warns for variable-backed rename-bin source residuals", async () => {
      const { result } = await runWarningCase({
        fileName: "commands.ts",
        source: ['const bin = "tailor-sdk";', 'spawn(bin, ["deploy"]);'].join("\n"),
        codemod: makeCodemod("test/rename-bin", partialTransformPath, ["**/*.ts"], [], {
          sourceStringLegacyPatterns: renameBin.sourceStringLegacyPatterns,
        }),
      });

      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toContain("commands.ts: contains");
      expect(result.warnings[0]).toContain("rule: test/rename-bin");
    });

    test("warns for source comment and JSX rename-bin residuals", async () => {
      const { result } = await runWarningCase({
        fileName: "commands.tsx",
        source: [
          "// tailor-sdk apply",
          "const docs = <code>tailor-sdk crash-report list</code>;",
        ].join("\n"),
        codemod: makeCodemod("test/rename-bin", partialTransformPath, ["**/*.tsx"], [], {
          sourceTextLegacyPatterns: renameBin.sourceTextLegacyPatterns,
        }),
      });

      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toContain("commands.tsx: contains");
      expect(result.warnings[0]).toContain("rule: test/rename-bin");
    });

    test("warns for quoted shell rename-bin residuals", async () => {
      const { result } = await runWarningCase({
        fileName: "commands.ts",
        source: [
          'const note = "unrelated";',
          "const command = 'bash -lc \"tailor-sdk crash-report list\"';",
        ].join("\n"),
        codemod: makeCodemod("test/rename-bin", partialTransformPath, ["**/*.ts"], [], {
          sourceStringLegacyPatterns: renameBin.sourceStringLegacyPatterns,
        }),
      });

      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toContain("commands.ts: contains");
      expect(result.warnings[0]).toContain("rule: test/rename-bin");
    });

    test("warns for quoted legacy CLI residuals", async () => {
      const { result } = await runWarningCase({
        fileName: "commands.ts",
        source: "const message = 'Run \"tailor-sdk crash-report list\" manually';",
        codemod: makeCodemod("test/rename-bin", partialTransformPath, ["**/*.ts"], [], {
          sourceStringLegacyPatterns: renameBin.sourceStringLegacyPatterns,
        }),
      });

      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toContain("commands.ts: contains");
      expect(result.warnings[0]).toContain("rule: test/rename-bin");
    });

    test("warns for source command residuals with shadowed aliases", async () => {
      const { result } = await runWarningCase({
        fileName: "commands.ts",
        source: [
          'const bin = "tailor-sdk";',
          'spawn(bin, ["apply"]);',
          "function shadow() {",
          '  const bin = "tailor";',
          "  return bin;",
          "}",
        ].join("\n"),
        codemod: makeCodemod("test/rename-bin", partialTransformPath, ["**/*.ts"], [], {
          sourceStringLegacyPatterns: renameBin.sourceStringLegacyPatterns,
        }),
      });

      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toContain("commands.ts: contains");
      expect(result.warnings[0]).toContain("rule: test/rename-bin");
    });

    test.each([
      [
        "ignores a source command whose executable const is declared in a nested function",
        ["function setup() {", '  const bin = "legacy-cli";', "}", 'spawn(bin, ["run"]);'],
        0,
      ],
      [
        "warns for a source command whose executable const follows a destructured const",
        ['const [first] = "legacy-cli";', 'const bin = "legacy-cli";', 'spawn(bin, ["run"]);'],
        1,
      ],
      [
        "warns for an option value in an array nested in a Tailor CLI array",
        ['const nested = ["tailor", ["--name", "tailor-sdk legacy-cli run"]];'],
        1,
      ],
    ])("%s", async (_, lines, warnings) => {
      const { result } = await runWarningCase({
        fileName: "commands.ts",
        source: lines.join("\n"),
        codemod: makeCodemod("test/legacy-cli", partialTransformPath, ["**/*.ts"], [], {
          sourceStringLegacyPatterns: ["legacy-cli run"],
        }),
      });

      expect(result.warnings).toHaveLength(warnings);
    });

    test.each([
      [
        "calls with variable-backed executables",
        (count: number) => [
          ...Array.from({ length: count }, (_, i) => `const value${i} = "value${i}";`),
          ...Array.from({ length: count }, (_, i) => `run(value${i}, ["deploy"]);`),
        ],
      ],
      [
        "declarators in one declaration",
        (count: number) => [
          `const ${Array.from({ length: count }, (_, i) => `value${i} = "value${i}"`).join(", ")};`,
        ],
      ],
      [
        "array elements",
        (count: number) => [
          "export const users = [",
          ...Array.from({ length: count }, (_, i) => `  { id: ${i}, name: "user${i}" },`),
          "];",
        ],
      ],
    ])("warns for source command residuals beside many %s in linear time", async (_, linesFor) => {
      const visitedNodes = (count: number) =>
        countChildNodes(async () => {
          const { result } = await runWarningCase({
            fileName: "commands.ts",
            source: [
              ...linesFor(count),
              'const bin = "tailor-sdk";',
              'spawn(bin, ["apply"]);',
            ].join("\n"),
            codemod: makeCodemod("test/rename-bin", partialTransformPath, ["**/*.ts"], [], {
              sourceStringLegacyPatterns: renameBin.sourceStringLegacyPatterns,
            }),
          });
          expect(result.warnings).toHaveLength(1);
          expect(result.warnings[0]).toContain("rule: test/rename-bin");
        });

      expect(await visitedNodes(200)).toBeLessThan(3 * (await visitedNodes(100)));
    });

    test("warns for source command residuals before later fragments", async () => {
      const { result } = await runWarningCase({
        fileName: "commands.ts",
        source: [
          "const command = `${runner} tailor-sdk ${subcommand}`;",
          'const later = "deploy";',
        ].join("\n"),
        codemod: makeCodemod("test/rename-bin", partialTransformPath, ["**/*.ts"], [], {
          sourceStringLegacyPatterns: renameBin.sourceStringLegacyPatterns,
        }),
      });

      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toContain("commands.ts: contains");
      expect(result.warnings[0]).toContain("rule: test/rename-bin");
    });

    test("keeps multiple-spaced Tailor option values out of rename-bin residual warnings", async () => {
      const { result } = await runWarningCase({
        fileName: "commands.ts",
        source: 'const command = "tailor --name   tailor-sdk deploy";',
        codemod: makeCodemod("test/rename-bin", partialTransformPath, ["**/*.ts"], [], {
          sourceStringLegacyPatterns: renameBin.sourceStringLegacyPatterns,
        }),
      });

      expect(result.warnings).toEqual([]);
    });

    test("warns for dynamic template rename-bin residuals", async () => {
      const { result } = await runWarningCase({
        fileName: "commands.ts",
        source: "const command = `${runner} tailor-sdk ${subcommand}`;",
        codemod: makeCodemod("test/rename-bin", partialTransformPath, ["**/*.ts"], [], {
          sourceStringLegacyPatterns: renameBin.sourceStringLegacyPatterns,
        }),
      });

      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toContain("commands.ts: contains");
      expect(result.warnings[0]).toContain("rule: test/rename-bin");
    });

    test.each([
      [
        "a runner and a subcommand substitution before static arguments",
        "`${runner} tailor-sdk ${subcommand} --json`",
      ],
      ["a subcommand substitution before static arguments", "`tailor-sdk ${subcommand} --json`"],
    ])("warns for rename-bin residuals with %s", async (_name, template) => {
      const { result } = await runWarningCase({
        fileName: "commands.ts",
        source: `const command = ${template};`,
        codemod: makeCodemod("test/rename-bin", partialTransformPath, ["**/*.ts"], [], {
          sourceStringLegacyPatterns: renameBin.sourceStringLegacyPatterns,
        }),
      });

      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toContain("rule: test/rename-bin");
    });

    test("warns for dynamic package flag rename-bin residuals", async () => {
      const { result } = await runWarningCase({
        fileName: "commands.ts",
        source: "const command = `npx -p ${pkg} tailor-sdk login`;",
        codemod: makeCodemod("test/rename-bin", partialTransformPath, ["**/*.ts"], [], {
          sourceStringLegacyPatterns: renameBin.sourceStringLegacyPatterns,
        }),
      });

      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toContain("commands.ts: contains");
      expect(result.warnings[0]).toContain("rule: test/rename-bin");
    });

    test("keeps source string residual checks in non-Tailor option values", async () => {
      const { result } = await runWarningCase({
        fileName: "env.ts",
        source: 'spawn("node", ["-e", "process.env.LOG_LEVEL"]);',
        codemod: makeCodemod("test/env", partialTransformPath, ["**/*.ts"], [], {
          sourceStringLegacyPatterns: ["LOG_LEVEL"],
        }),
      });

      expect(result.warnings).toEqual([
        "env.ts: contains LOG_LEVEL but was not migrated automatically (rule: test/env). Manual migration may be needed.",
      ]);
    });

    test("keeps non-rename-bin source string residual checks in Tailor option values", async () => {
      const { result } = await runWarningCase({
        fileName: "env.ts",
        source: 'spawn("tailor", ["--arg", "LOG_LEVEL=debug", "deploy"]);',
        codemod: makeCodemod("test/env", partialTransformPath, ["**/*.ts"], [], {
          sourceStringLegacyPatterns: ["LOG_LEVEL"],
        }),
      });

      expect(result.warnings).toEqual([
        "env.ts: contains LOG_LEVEL but was not migrated automatically (rule: test/env). Manual migration may be needed.",
      ]);
    });

    test("flags files matching a suspicious pattern for LLM review", async () => {
      const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "runner-llm-test-"));
      tmpDir = dir;
      await fs.promises.writeFile(path.join(dir, "a.ts"), "executeScript({ arg: payload });\n");
      await fs.promises.writeFile(path.join(dir, "b.ts"), "const x = 1;\n");

      const result = await runCodemods(
        [
          {
            codemod: makeCodemod("test/llm", partialTransformPath, ["**/*.ts"], undefined, {
              suspiciousPatterns: ["executeScript"],
              prompt: "Rewrite remaining executeScript usages by hand.",
            }),
            scriptPath: partialTransformPath,
          },
        ],
        dir,
        true,
      );

      expect(result.llmReviews).toEqual([
        {
          codemodId: "test/llm",
          prompt: "Rewrite remaining executeScript usages by hand.",
          files: ["a.ts"],
        },
      ]);
    });

    test("flags runtime subpath imports left after conservative skips", async () => {
      const { codemod, scriptPath } = runnableCodemod("v2/runtime-subpath-namespace");
      const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "runner-runtime-test-"));
      tmpDir = dir;
      await fs.promises.writeFile(
        path.join(dir, "exports.ts"),
        [
          'import { get } from "@tailor-platform/sdk/runtime/aigateway";',
          "",
          "export { get };",
          "",
        ].join("\n"),
      );
      await fs.promises.writeFile(
        path.join(dir, "reexport.ts"),
        ['export { get } from "@tailor-platform/sdk/runtime/aigateway";', ""].join("\n"),
      );
      await fs.promises.writeFile(
        path.join(dir, "reexport-all.ts"),
        ['export * from "@tailor-platform/sdk/runtime/aigateway";', ""].join("\n"),
      );
      await fs.promises.writeFile(
        path.join(dir, "reexport-namespace.ts"),
        ['export * as aigateway from "@tailor-platform/sdk/runtime/aigateway";', ""].join("\n"),
      );
      await fs.promises.writeFile(
        path.join(dir, "dynamic.ts"),
        [
          'type ClientRef = import("@tailor-platform/sdk/runtime/idp").Client;',
          'const getGateway = (await import("@tailor-platform/sdk/runtime/aigateway")).get;',
          "",
        ].join("\n"),
      );
      await fs.promises.writeFile(
        path.join(dir, "dynamic-template.ts"),
        [
          "const getGateway = (await import(`@tailor-platform/sdk/runtime/aigateway`)).get;",
          "",
        ].join("\n"),
      );
      await fs.promises.writeFile(
        path.join(dir, "dynamic-const.ts"),
        [
          'const runtimeModule = "@tailor-platform/sdk/runtime/aigateway";',
          "const getGateway = (await import(runtimeModule)).get;",
          "",
        ].join("\n"),
      );
      await fs.promises.writeFile(
        path.join(dir, "type-reference.ts"),
        [
          'import type { Client } from "@tailor-platform/sdk/runtime/idp";',
          "",
          "type RuntimeClient = Client;",
          "",
        ].join("\n"),
      );
      await fs.promises.writeFile(
        path.join(dir, "namespace-type.ts"),
        [
          'import * as idp from "@tailor-platform/sdk/runtime/idp";',
          "",
          "type RuntimeConfig = idp.ClientConfig;",
          "",
        ].join("\n"),
      );
      await fs.promises.writeFile(
        path.join(dir, "require.cjs"),
        [
          'const { get } = require("@tailor-platform/sdk/runtime/aigateway");',
          "module.exports = get;",
          "",
        ].join("\n"),
      );
      await fs.promises.writeFile(
        path.join(dir, "import-equals.cts"),
        [
          'import iconv = require("@tailor-platform/sdk/runtime/iconv");',
          "",
          "export const encode = iconv.encode;",
          "",
        ].join("\n"),
      );
      await fs.promises.writeFile(
        path.join(dir, "default-import.ts"),
        [
          'import iconv from "@tailor-platform/sdk/runtime/iconv";',
          "",
          'iconv.convert("a", "UTF-8", "Shift_JIS");',
          "",
        ].join("\n"),
      );
      await fs.promises.writeFile(
        path.join(dir, "aggregate-destructure.ts"),
        [
          'import { file as runtimeFile } from "@tailor-platform/sdk/runtime";',
          "",
          "const { deleteFile } = runtimeFile;",
          "",
        ].join("\n"),
      );
      await fs.promises.writeFile(
        path.join(dir, "shadow-only.ts"),
        [
          'import { file as runtimeFile } from "@tailor-platform/sdk/runtime";',
          "",
          "function remove(runtimeFile: { deleteFile(): void }) {",
          "  runtimeFile.deleteFile();",
          "}",
          "",
        ].join("\n"),
      );

      const result = await runCodemods([{ codemod, scriptPath }], dir, true);

      expect(result.changed).toBe(false);
      expect(result.llmReviews).toEqual([
        {
          codemodId: "v2/runtime-subpath-namespace",
          prompt: codemod.prompt,
          files: [
            "aggregate-destructure.ts",
            "default-import.ts",
            "dynamic-const.ts",
            "dynamic-template.ts",
            "dynamic.ts",
            "exports.ts",
            "import-equals.cts",
            "namespace-type.ts",
            "reexport-all.ts",
            "reexport-namespace.ts",
            "reexport.ts",
            "require.cjs",
            "type-reference.ts",
          ],
          findings: [
            expect.objectContaining({
              file: "aggregate-destructure.ts",
              line: 3,
              excerpt: "{ deleteFile } = runtimeFile",
            }),
            expect.objectContaining({
              file: "default-import.ts",
              line: 1,
              excerpt: 'import iconv from "@tailor-platform/sdk/runtime/iconv";',
            }),
            expect.objectContaining({
              file: "dynamic-const.ts",
              line: 2,
              excerpt: "(await import(runtimeModule)).get",
            }),
            expect.objectContaining({
              file: "dynamic-template.ts",
              line: 1,
              excerpt: "(await import(`@tailor-platform/sdk/runtime/aigateway`)).get",
            }),
            expect.objectContaining({
              file: "dynamic.ts",
              line: 1,
              excerpt: 'import("@tailor-platform/sdk/runtime/idp").Client',
            }),
            expect.objectContaining({
              file: "dynamic.ts",
              line: 2,
              excerpt: '(await import("@tailor-platform/sdk/runtime/aigateway")).get',
            }),
            expect.objectContaining({
              file: "exports.ts",
              line: 1,
              excerpt: 'import { get } from "@tailor-platform/sdk/runtime/aigateway";',
            }),
            expect.objectContaining({
              file: "import-equals.cts",
              line: 1,
              excerpt: 'import iconv = require("@tailor-platform/sdk/runtime/iconv");',
            }),
            expect.objectContaining({
              file: "namespace-type.ts",
              line: 1,
              excerpt: 'import * as idp from "@tailor-platform/sdk/runtime/idp";',
            }),
            expect.objectContaining({
              file: "reexport-all.ts",
              line: 1,
              excerpt: 'export * from "@tailor-platform/sdk/runtime/aigateway";',
            }),
            expect.objectContaining({
              file: "reexport-namespace.ts",
              line: 1,
              excerpt: 'export * as aigateway from "@tailor-platform/sdk/runtime/aigateway";',
            }),
            expect.objectContaining({
              file: "reexport.ts",
              line: 1,
              excerpt: 'export { get } from "@tailor-platform/sdk/runtime/aigateway";',
            }),
            expect.objectContaining({
              file: "require.cjs",
              line: 1,
              excerpt: 'require("@tailor-platform/sdk/runtime/aigateway")',
            }),
            expect.objectContaining({
              file: "type-reference.ts",
              line: 1,
              excerpt: 'import type { Client } from "@tailor-platform/sdk/runtime/idp";',
            }),
          ],
        },
      ]);
    });

    test("flags unresolved auth connection token helper usages for LLM review", async () => {
      const { codemod, scriptPath } = runnableCodemod("v2/auth-connection-token-helper");
      const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "runner-auth-token-test-"));
      tmpDir = dir;
      await fs.promises.writeFile(
        path.join(dir, "migrated.ts"),
        [
          'import { auth } from "../tailor.config";',
          "",
          "export async function run() {",
          '  return auth.getConnectionToken("google");',
          "}",
          "",
        ].join("\n"),
      );
      await fs.promises.writeFile(
        path.join(dir, "default-import.ts"),
        [
          'import config from "../tailor.config";',
          "",
          "export async function run() {",
          '  return config.auth.getConnectionToken("google");',
          "}",
          "",
        ].join("\n"),
      );
      await fs.promises.writeFile(
        path.join(dir, "reexported-config.ts"),
        [
          'import { auth } from "../app-config";',
          "",
          "export async function run() {",
          '  return auth.getConnectionToken("google");',
          "}",
          "",
        ].join("\n"),
      );
      await fs.promises.writeFile(
        path.join(dir, "computed.ts"),
        [
          'import { auth } from "../tailor.config";',
          "",
          'export const token = await auth["getConnectionToken"]("google");',
          "",
        ].join("\n"),
      );
      await fs.promises.writeFile(
        path.join(dir, "destructure.ts"),
        [
          'import { auth } from "../tailor.config";',
          "",
          "export const { getConnectionToken } = auth;",
          "",
        ].join("\n"),
      );
      await fs.promises.writeFile(
        path.join(dir, "cjs-require.js"),
        [
          'const { auth } = require("../tailor.config");',
          "",
          'exports.token = auth.getConnectionToken("google");',
          "",
        ].join("\n"),
      );
      await fs.promises.writeFile(
        path.join(dir, "collision.ts"),
        [
          'import { auth } from "../tailor.config";',
          "",
          "const authconnection = createClient();",
          "",
          "export async function run() {",
          '  return auth.getConnectionToken("google");',
          "}",
          "",
        ].join("\n"),
      );
      await fs.promises.writeFile(
        path.join(dir, "shadowed.ts"),
        [
          'import { auth } from "../tailor.config";',
          "",
          "export async function run(auth: { getConnectionToken(name: string): Promise<string> }) {",
          '  return auth.getConnectionToken("google");',
          "}",
          "",
        ].join("\n"),
      );

      using _stderrSpy = vi.spyOn(process.stderr, "write").mockReturnValue(true);

      const result = await runCodemods([{ codemod, scriptPath }], dir, true);

      expect(result.changed).toBe(true);
      expect(result.llmReviews).toEqual([
        {
          codemodId: "v2/auth-connection-token-helper",
          prompt: codemod.prompt,
          files: [
            "cjs-require.js",
            "collision.ts",
            "computed.ts",
            "default-import.ts",
            "destructure.ts",
            "reexported-config.ts",
            "shadowed.ts",
          ],
          findings: [
            expect.objectContaining({
              file: "cjs-require.js",
              line: 3,
              excerpt: 'exports.token = auth.getConnectionToken("google");',
            }),
            expect.objectContaining({
              file: "collision.ts",
              line: 6,
              excerpt: 'return auth.getConnectionToken("google");',
            }),
            expect.objectContaining({
              file: "computed.ts",
              line: 3,
              excerpt: 'export const token = await auth["getConnectionToken"]("google");',
            }),
            expect.objectContaining({
              file: "default-import.ts",
              line: 4,
              excerpt: 'return config.auth.getConnectionToken("google");',
            }),
            expect.objectContaining({
              file: "destructure.ts",
              line: 3,
              excerpt: "export const { getConnectionToken } = auth;",
            }),
            expect.objectContaining({
              file: "reexported-config.ts",
              line: 4,
              excerpt: 'return auth.getConnectionToken("google");',
            }),
            expect.objectContaining({
              file: "shadowed.ts",
              line: 4,
              excerpt: 'return auth.getConnectionToken("google");',
            }),
          ],
        },
      ]);
    });

    test("suppresses LLM review when a superseding codemod is selected", async () => {
      const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "runner-llm-superseded-"));
      tmpDir = dir;
      await fs.promises.writeFile(
        path.join(dir, "a.ts"),
        "createResolver({ authInvoker: auth.invoker(machineUserName) });\n",
      );

      const result = await runCodemods(
        [
          {
            codemod: makeCodemod("test/helper", undefined, ["**/*.ts"], undefined, {
              suspiciousPatterns: ["auth.invoker"],
              prompt: "Keep authInvoker and unwrap auth.invoker.",
              reviewSupersededBy: ["test/rename"],
            }),
          },
          {
            codemod: makeCodemod("test/rename", undefined, ["**/*.ts"], undefined, {
              suspiciousPatterns: ["auth.invoker"],
              prompt: "Rename authInvoker to invoker and unwrap auth.invoker.",
            }),
          },
        ],
        dir,
        true,
      );

      expect(result.llmReviews).toEqual([
        {
          codemodId: "test/rename",
          prompt: "Rename authInvoker to invoker and unwrap auth.invoker.",
          files: ["a.ts"],
        },
      ]);
    });

    test("AND-group suspicious pattern flags only when every substring co-occurs", async () => {
      const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "runner-llm-and-test-"));
      tmpDir = dir;
      await fs.promises.writeFile(
        path.join(dir, "unresolved.ts"),
        "const serialized = JSON.stringify(payload);\nawait executeScript({ arg: serialized });\n",
      );
      await fs.promises.writeFile(
        path.join(dir, "already-plain.ts"),
        "await executeScript({ arg: payload });\n",
      );
      await fs.promises.writeFile(
        path.join(dir, "non-arg-json.ts"),
        "await executeScript({ code: JSON.stringify(meta) });\n",
      );

      const result = await runCodemods(
        [
          {
            codemod: makeCodemod("test/llm", partialTransformPath, ["**/*.ts"], undefined, {
              suspiciousPatterns: [["executeScript", "JSON.stringify", "arg:"]],
              prompt: "Rewrite remaining executeScript usages by hand.",
            }),
            scriptPath: partialTransformPath,
          },
        ],
        dir,
        true,
      );

      expect(result.llmReviews).toEqual([
        {
          codemodId: "test/llm",
          prompt: "Rewrite remaining executeScript usages by hand.",
          files: ["unresolved.ts"],
        },
      ]);
    });

    test("AND-group suspicious pattern supports regex members", async () => {
      const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "runner-llm-regex-test-"));
      tmpDir = dir;
      await fs.promises.writeFile(
        path.join(dir, "spaced-colon.ts"),
        "const serialized = JSON.stringify(payload);\nawait executeScript({ arg : serialized });\n",
      );
      await fs.promises.writeFile(
        path.join(dir, "already-plain.ts"),
        "await executeScript({ arg : payload });\n",
      );

      const result = await runCodemods(
        [
          {
            codemod: makeCodemod("test/llm", partialTransformPath, ["**/*.ts"], undefined, {
              suspiciousPatterns: [["executeScript", "JSON.stringify", /\barg\s*:/]],
              prompt: "Rewrite remaining executeScript usages by hand.",
            }),
            scriptPath: partialTransformPath,
          },
        ],
        dir,
        true,
      );

      expect(result.llmReviews).toEqual([
        {
          codemodId: "test/llm",
          prompt: "Rewrite remaining executeScript usages by hand.",
          files: ["spaced-colon.ts"],
        },
      ]);
    });

    test("does not flag for LLM review without a prompt", async () => {
      const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "runner-llm-noprompt-test-"));
      tmpDir = dir;
      await fs.promises.writeFile(path.join(dir, "a.ts"), "executeScript({ arg: payload });\n");

      const result = await runCodemods(
        [
          {
            codemod: makeCodemod("test/llm", partialTransformPath, ["**/*.ts"], undefined, {
              suspiciousPatterns: ["executeScript"],
            }),
            scriptPath: partialTransformPath,
          },
        ],
        dir,
        true,
      );

      expect(result.llmReviews).toEqual([]);
    });

    test("ignores source comments, strings, and the string type keyword for LLM review patterns", async () => {
      const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "runner-llm-source-test-"));
      tmpDir = dir;
      await fs.promises.writeFile(
        path.join(dir, "a.ts"),
        [
          "// executeScript({ arg: payload });",
          'const name = "executeScript";',
          "const template = `executeScript`;",
          "const key = ctx.secrets as string;",
        ].join("\n"),
      );

      const result = await runCodemods(
        [
          {
            codemod: makeCodemod("test/llm", partialTransformPath, ["**/*.ts"], undefined, {
              suspiciousPatterns: ["executeScript", /\bsecrets\s+as\s+\w+/],
              prompt: "Rewrite remaining executeScript usages by hand.",
            }),
            scriptPath: partialTransformPath,
          },
        ],
        dir,
        true,
      );

      expect(result.llmReviews).toEqual([]);
    });

    test("flags source strings matching source-string suspicious patterns for LLM review", async () => {
      const dir = await fs.promises.mkdtemp(
        path.join(os.tmpdir(), "runner-llm-source-string-test-"),
      );
      tmpDir = dir;
      const embeddedCode = [
        'const client = new tailor.idp.Client({ namespace: "default" });',
        "const C = tailor.idp.Client;",
        'await tailor.secretmanager.getSecret("vault", "key");',
        "const { getSecret } = tailor.secretmanager;",
        "const getInvoker = tailor.context.getInvoker;",
        "const { upload } = tailordb.file;",
        "const e: TailorErrors = err;",
        "type R = Promise<tailordb.QueryResult<User>>;",
      ].join("\\n");
      const typeOnlyEmbeddedCode = [
        "type U = Promise<tailor.idp.User>;",
        "type Ctor = typeof tailordb.Client;",
        "return tailordb.Client;",
        "foo(tailordb.Client);",
        "type F = () => tailordb.QueryResult<User>;",
      ].join("\\n");
      const seedSource = [
        `const code = \`${embeddedCode}\`;`,
        'const note = "tailor.idp.Client is mentioned in prose";',
      ].join("\n");
      await fs.promises.writeFile(path.join(dir, "seed.mjs"), seedSource);
      await fs.promises.writeFile(
        path.join(dir, "escaped.mjs"),
        'const code = "const C =\\n tailor.idp.Client;";',
      );
      await fs.promises.writeFile(
        path.join(dir, "types.mjs"),
        `const code = \`${typeOnlyEmbeddedCode}\`;`,
      );
      await fs.promises.writeFile(
        path.join(dir, "prose.mjs"),
        ['const separator = "=";', 'const note = "tailor.idp.Client is mentioned in prose";'].join(
          "\n",
        ),
      );

      const result = await runCodemods(
        [
          {
            codemod: makeCodemod(
              "test/llm-source-string",
              partialTransformPath,
              ["**/*.{ts,js,mjs,cjs}"],
              undefined,
              {
                sourceStringSuspiciousPatterns: [
                  "new tailor.idp.Client",
                  /[=(:,[]\s*tailor\.idp\.Client\b/,
                  /(?:(?:=>|[=(:,<{]|\[)\s*|\b(?:return|await|typeof)\s+)tailor\.(?:context|idp|secretmanager)(?:\.[A-Za-z_$][\w$]*)?\b/,
                  /\btailor\.(?:idp|secretmanager)\.[A-Za-z_$][\w$]*\s*\(/,
                  /(?:(?:[=(:,{]|\[)\s*|\b(?:return|await)\s+)tailordb\.file\b/,
                  /(?:\bnew\s+|(?:=>|[=(:,<{]|\[)\s*|\b(?:return|await|typeof)\s+)tailordb\.(?:Client|QueryResult)\b/,
                  /<\s*tailordb\.(?:QueryResult)\b/,
                  /(?:[:=<]\s*|\bas\s+)Tailor(?:Errors)\b/,
                ],
                prompt: "Review embedded runtime global usage by hand.",
              },
            ),
            scriptPath: partialTransformPath,
          },
        ],
        dir,
        true,
      );

      expect(result.llmReviews).toHaveLength(1);
      expect(result.llmReviews[0]).toMatchObject({
        codemodId: "test/llm-source-string",
        prompt: "Review embedded runtime global usage by hand.",
      });
      expect(result.llmReviews[0]?.files).toEqual(
        expect.arrayContaining(["escaped.mjs", "seed.mjs", "types.mjs"]),
      );
      expect(result.llmReviews[0]?.files).toHaveLength(3);
    });

    test("keeps LLM review patterns inside template substitutions", async () => {
      const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "runner-llm-source-test-"));
      tmpDir = dir;
      await fs.promises.writeFile(
        path.join(dir, "a.ts"),
        "const message = `${executeScript({ arg: payload })}`;\n",
      );

      const result = await runCodemods(
        [
          {
            codemod: makeCodemod("test/llm", partialTransformPath, ["**/*.ts"], undefined, {
              suspiciousPatterns: ["executeScript"],
              prompt: "Rewrite remaining executeScript usages by hand.",
            }),
            scriptPath: partialTransformPath,
          },
        ],
        dir,
        true,
      );

      expect(result.llmReviews).toEqual([
        {
          codemodId: "test/llm",
          prompt: "Rewrite remaining executeScript usages by hand.",
          files: ["a.ts"],
        },
      ]);
    });

    test("keeps LLM review patterns after nested template substitutions", async () => {
      const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "runner-llm-source-test-"));
      tmpDir = dir;
      await fs.promises.writeFile(
        path.join(dir, "a.ts"),
        "const message = `${`prefix ${foo}`.toString(executeScript())}`;\n",
      );

      const result = await runCodemods(
        [
          {
            codemod: makeCodemod("test/llm", partialTransformPath, ["**/*.ts"], undefined, {
              suspiciousPatterns: ["executeScript"],
              prompt: "Rewrite remaining executeScript usages by hand.",
            }),
            scriptPath: partialTransformPath,
          },
        ],
        dir,
        true,
      );

      expect(result.llmReviews).toEqual([
        {
          codemodId: "test/llm",
          prompt: "Rewrite remaining executeScript usages by hand.",
          files: ["a.ts"],
        },
      ]);
    });

    test.each([
      ["an escape sequence", 'run("tailor deploy C:\\\\proj\\\\a.ts --flag x");\n'],
      ["a tab escape", 'run("tailor deploy\\ta.ts --flag x");\n'],
      ["a template substitution", "run(`tailor deploy ${file} --flag x`);\n"],
      ["a nested template substitution", "run(`tailor deploy ${`${dir}/a.ts`} --flag x`);\n"],
    ])("keeps a string command whole across %s", async (_name, source) => {
      const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "runner-llm-source-test-"));
      tmpDir = dir;
      await fs.promises.writeFile(path.join(dir, "a.ts"), source);

      const result = await runCodemods(
        [
          {
            codemod: makeCodemod("test/llm", partialTransformPath, ["**/*.ts"], undefined, {
              sourceStringSuspiciousPatterns: [/\btailor deploy[^\0]*? --flag\b/],
              prompt: "Review by hand.",
            }),
            scriptPath: partialTransformPath,
          },
        ],
        dir,
        true,
      );

      expect(result.llmReviews.flatMap((review) => review.files)).toEqual(["a.ts"]);
    });

    describe("jsonStringSuspiciousPatterns", () => {
      async function reviewedFiles(
        json: string,
        extra: Pick<TestCodemodExtra, "suspiciousPatterns" | "jsonStringSuspiciousPatterns">,
      ): Promise<string[]> {
        const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "runner-llm-json-test-"));
        tmpDir = dir;
        await fs.promises.writeFile(path.join(dir, "a.json"), json);

        const result = await runCodemods(
          [
            {
              codemod: makeCodemod("test/llm", partialTransformPath, ["**/*.json"], undefined, {
                ...extra,
                prompt: "Review by hand.",
              }),
              scriptPath: partialTransformPath,
            },
          ],
          dir,
          true,
        );
        return result.llmReviews.flatMap((review) => review.files);
      }

      test("matches inside one string value", async () => {
        const files = await reviewedFiles('{"x":"one two"}', {
          jsonStringSuspiciousPatterns: [/\bone\b[^\0]*\btwo\b/],
        });

        expect(files).toEqual(["a.json"]);
      });

      test("does not match across two string values even when the pattern allows any character", async () => {
        const files = await reviewedFiles('{"x":"one","y":"two"}', {
          jsonStringSuspiciousPatterns: [/one[\s\S]*two/],
        });

        expect(files).toEqual([]);
      });

      test("requires every pattern of a group to match inside the same string value", async () => {
        const files = await reviewedFiles('{"x":"one","y":"two"}', {
          jsonStringSuspiciousPatterns: [["one", "two"]],
        });

        expect(files).toEqual([]);
      });

      test.each([
        ["with jsonStringSuspiciousPatterns", { jsonStringSuspiciousPatterns: [/\bnever\b/] }],
        ["without jsonStringSuspiciousPatterns", { suspiciousPatterns: [/\bnever\b/] }],
      ])("reads a deeply nested JSON file %s", async (_name, extra) => {
        const depth = 20000;
        const files = await reviewedFiles(`{"a":${"[".repeat(depth)}${"]".repeat(depth)}}`, extra);

        expect(files).toEqual([]);
      });

      test("keeps a string value that holds a NUL character as one value", async () => {
        const files = await reviewedFiles('{"x":"one\\u0000two"}', {
          jsonStringSuspiciousPatterns: [["one", "two"]],
        });

        expect(files).toEqual(["a.json"]);
      });

      test("does not match an anchored pattern against part of a value that holds a NUL character", async () => {
        const files = await reviewedFiles('{"x":"one\\u0000two"}', {
          jsonStringSuspiciousPatterns: [/^one$/],
        });

        expect(files).toEqual([]);
      });

      test("does not match an empty pattern in a JSON file without string values", async () => {
        const files = await reviewedFiles('{"a":1}', {
          jsonStringSuspiciousPatterns: [/^$/],
        });

        expect(files).toEqual([]);
      });

      test("does not match a key", async () => {
        const files = await reviewedFiles('{"one":"x"}', {
          jsonStringSuspiciousPatterns: [/\bone\b/],
        });

        expect(files).toEqual([]);
      });

      test("replaces suspiciousPatterns for a JSON file that parses", async () => {
        const files = await reviewedFiles('{"x":"one","y":"two"}', {
          suspiciousPatterns: [/one[^\0]*two/],
          jsonStringSuspiciousPatterns: [/\bnever\b/],
        });

        expect(files).toEqual([]);
      });

      test("falls back to suspiciousPatterns for a JSON file that does not parse", async () => {
        const files = await reviewedFiles('{"x":"one","y":"two",}', {
          suspiciousPatterns: [/one[^\0]*two/],
          jsonStringSuspiciousPatterns: [/\bnever\b/],
        });

        expect(files).toEqual(["a.json"]);
      });
    });

    test.each([
      [
        "a word boundary after a substitution",
        "run(`x ${dir}tailor deploy`);\n",
        /\btailor deploy/,
      ],
      [
        "a word boundary before a substitution",
        "run(`tailor deploy${dir} x`);\n",
        /tailor deploy\b/,
      ],
      ["a leading substitution", "run(`${dir} tailor deploy ${file}`);\n", /^ tailor deploy $/],
      ["a hex escape", 'run("tailor dep\\x6coy");\n', /tailor dep[^\0 ]oy/],
      ["an escaped dollar sign", 'run("curl \\$PLATFORM_URL");\n', "PLATFORM_URL"],
    ])("keeps a string command readable with %s", async (_name, source, pattern) => {
      const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "runner-llm-source-test-"));
      tmpDir = dir;
      await fs.promises.writeFile(path.join(dir, "a.ts"), source);

      const result = await runCodemods(
        [
          {
            codemod: makeCodemod("test/llm", partialTransformPath, ["**/*.ts"], undefined, {
              sourceStringSuspiciousPatterns: [pattern],
              prompt: "Review by hand.",
            }),
            scriptPath: partialTransformPath,
          },
        ],
        dir,
        true,
      );

      expect(result.llmReviews.flatMap((review) => review.files)).toEqual(["a.ts"]);
    });

    test("keeps LLM review patterns after regex literals with escaped slashes", async () => {
      const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "runner-llm-source-test-"));
      tmpDir = dir;
      await fs.promises.writeFile(
        path.join(dir, "a.ts"),
        "const re = /https?:\\/\\//; executeScript({ arg: payload });\n",
      );

      const result = await runCodemods(
        [
          {
            codemod: makeCodemod("test/llm", partialTransformPath, ["**/*.ts"], undefined, {
              suspiciousPatterns: ["executeScript"],
              prompt: "Rewrite remaining executeScript usages by hand.",
            }),
            scriptPath: partialTransformPath,
          },
        ],
        dir,
        true,
      );

      expect(result.llmReviews).toEqual([
        {
          codemodId: "test/llm",
          prompt: "Rewrite remaining executeScript usages by hand.",
          files: ["a.ts"],
        },
      ]);
    });

    test("emits a blanket LLM review for a codemod-less manual entry", async () => {
      const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "runner-manual-test-"));
      tmpDir = dir;
      await fs.promises.writeFile(path.join(dir, "a.ts"), "const x = 1;\n");

      const result = await runCodemods(
        [
          {
            codemod: makeCodemod("test/manual", undefined, ["**/*.ts"], undefined, {
              prompt: "Do the manual change.",
            }),
            scriptPath: undefined,
          },
        ],
        dir,
        true,
      );

      expect(result.changed).toBe(false);
      expect(result.llmReviews).toEqual([
        { codemodId: "test/manual", prompt: "Do the manual change.", files: [] },
      ]);
    });

    test("does not emit a blanket review for a legacy-pattern entry with a prompt", async () => {
      const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "runner-legacy-prompt-test-"));
      tmpDir = dir;
      await fs.promises.writeFile(path.join(dir, "a.ts"), "const x = 1;\n");

      const result = await runCodemods(
        [
          {
            codemod: makeCodemod("test/legacy", partialTransformPath, ["**/*.ts"], ["needle"], {
              prompt: "Finish the residual.",
            }),
            scriptPath: partialTransformPath,
          },
        ],
        dir,
        true,
      );

      // legacy-pattern entries surface via warnings, not a blanket llmReview.
      expect(result.llmReviews).toEqual([]);
    });

    test("AND-group legacy pattern warns only when every substring co-occurs", async () => {
      const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "runner-and-group-test-"));
      tmpDir = dir;
      await fs.promises.writeFile(
        path.join(dir, "both.ts"),
        "executeScript({ arg: payload });\nconst s = JSON.stringify(x);\n",
        "utf-8",
      );
      await fs.promises.writeFile(
        path.join(dir, "only-stringify.ts"),
        "const s = JSON.stringify(x);\n",
        "utf-8",
      );

      const result = await runCodemods(
        [
          {
            codemod: makeCodemod(
              "test/and-group",
              partialTransformPath,
              ["**/*.ts"],
              [["executeScript", "JSON.stringify"]],
            ),
            scriptPath: partialTransformPath,
          },
        ],
        dir,
        true,
      );

      expect(result.warnings).toEqual([
        "both.ts: contains executeScript + JSON.stringify but was not migrated automatically (rule: test/and-group). Manual migration may be needed.",
      ]);
    });
  });

  describe("project transforms", () => {
    const renamePath = path.join(os.tmpdir(), "transform-project-rename.ts");
    const projectPath = path.join(os.tmpdir(), "transform-project-merge.ts");
    const findingPath = path.join(os.tmpdir(), "transform-project-finding.ts");

    aroundEach(async (runTest) => {
      await fs.promises.writeFile(
        renamePath,
        `export default function transform(source) {
          return source.includes("oldFunc") ? source.replace(/\\boldFunc\\b/g, "newFunc") : null;
        }`,
        "utf-8",
      );
      await fs.promises.writeFile(
        projectPath,
        `export function transformProject(project) {
          const a = project.read("a.ts");
          if (a === undefined || !project.paths.includes("c.ts")) return {};
          return {
            writes: { "merged/b.ts": a + project.read("c.ts") },
            deletes: ["c.ts"],
            warnings: ["merged a.ts and c.ts"],
          };
        }`,
        "utf-8",
      );
      await fs.promises.writeFile(
        findingPath,
        `export function transformProject(project) {
          if (!project.paths.includes("flag.ts")) return {};
          return { findings: [{ file: "flag.ts", line: 1, message: "merge by hand", excerpt: "flag" }] };
        }`,
        "utf-8",
      );
      await runTest();
      for (const file of [renamePath, projectPath, findingPath]) {
        await fs.promises.rm(file, { force: true });
      }
    });

    async function project(files: Record<string, string>): Promise<string> {
      const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "runner-project-test-"));
      tmpDir = dir;
      for (const [file, content] of Object.entries(files)) {
        await fs.promises.writeFile(path.join(dir, file), content, "utf-8");
      }
      return dir;
    }

    const merge = [
      { codemod: makeCodemod("test/rename", renamePath), scriptPath: renamePath },
      {
        codemod: makeCodemod("test/merge", projectPath, undefined, ["oldFunc"]),
        scriptPath: projectPath,
      },
    ];

    test("reads per-file results, creates and deletes files", async () => {
      const dir = await project({ "a.ts": "oldFunc();\n", "c.ts": "oldFunc(2);\n" });

      const result = await runCodemods(merge, dir, false);

      expect(await fs.promises.readFile(path.join(dir, "merged/b.ts"), "utf-8")).toBe(
        "newFunc();\nnewFunc(2);\n",
      );
      expect(fs.existsSync(path.join(dir, "c.ts"))).toBe(false);
      expect(result.filesModified.map((file) => path.relative(dir, file)).toSorted()).toEqual([
        "a.ts",
        "merged/b.ts",
      ]);
      expect(result.filesDeleted.map((file) => path.relative(dir, file))).toEqual(["c.ts"]);
      expect(result.warnings).toEqual(["merged a.ts and c.ts"]);
      expect([...result.appliedCodemodIds].toSorted()).toEqual(["test/merge", "test/rename"]);
    });

    test("leaves the project unchanged in a dry run and diffs created and deleted files", async () => {
      const dir = await project({ "a.ts": "oldFunc();\n", "c.ts": "oldFunc(2);\n" });
      const stderr: string[] = [];
      using _stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
        stderr.push(String(chunk));
        return true;
      });

      const result = await runCodemods(merge, dir, true);

      expect(fs.readdirSync(dir).toSorted()).toEqual(["a.ts", "c.ts"]);
      expect(await fs.promises.readFile(path.join(dir, "c.ts"), "utf-8")).toBe("oldFunc(2);\n");
      expect(result.filesDeleted.map((file) => path.relative(dir, file))).toEqual(["c.ts"]);
      const output = stderr.join("");
      expect(output).toContain(`+++ ${path.join(dir, "merged/b.ts")}`);
      expect(output).toContain("+newFunc(2);");
      expect(output).toContain(`--- ${path.join(dir, "c.ts")}`);
      expect(output).toContain("-oldFunc(2);");
    });

    test("reviews a project transform only where it reports findings", async () => {
      const codemod = makeCodemod("test/finding", findingPath, undefined, undefined, {
        prompt: "Merge the configs by hand.",
      });
      const withoutFinding = await project({ "a.ts": "const a = 1;\n" });

      expect(
        (await runCodemods([{ codemod, scriptPath: findingPath }], withoutFinding, true))
          .llmReviews,
      ).toEqual([]);

      const withFinding = await project({ "flag.ts": "flag();\n" });
      expect(
        (await runCodemods([{ codemod, scriptPath: findingPath }], withFinding, true)).llmReviews,
      ).toEqual([
        {
          codemodId: "test/finding",
          prompt: "Merge the configs by hand.",
          files: ["flag.ts"],
          findings: [{ file: "flag.ts", line: 1, message: "merge by hand", excerpt: "flag" }],
        },
      ]);
    });

    test("drops the warnings of a file a project transform deletes", async () => {
      const dir = await project({ "a.ts": "const a = 1;\n", "c.ts": "oldFunc(2);\n" });

      const result = await runCodemods(
        [
          {
            codemod: makeCodemod("test/merge", projectPath, undefined, ["oldFunc"]),
            scriptPath: projectPath,
          },
        ],
        dir,
        true,
      );

      expect(result.warnings).toEqual(["merged a.ts and c.ts"]);
    });

    test("reports the findings on a merged file at the line its code moved to", async () => {
      const detectorPath = path.join(os.tmpdir(), "transform-project-detector.ts");
      const movePath = path.join(os.tmpdir(), "transform-project-move.ts");
      await fs.promises.writeFile(
        detectorPath,
        `export default function transform() { return null; }
        export function reviewFindings(source, filePath, relativePath) {
          return source.split("\\n").flatMap((line, index) =>
            line.includes("flagMe") ? [{ file: relativePath, line: index + 1, message: "flagged", excerpt: line.trim() }] : []);
        }`,
        "utf-8",
      );
      await fs.promises.writeFile(
        movePath,
        `export function transformProject(project) {
          const c = project.read("c.ts");
          if (c === undefined) return {};
          return {
            writes: { "merged.ts": '// second(); flagMe(); rebased("x");\\n' + c.replace("./x", "./c/x") },
            deletes: ["c.ts"],
            mergedInto: { "c.ts": "merged.ts" },
            findings: [
              { file: "c.ts", line: 2, message: "moved", excerpt: "second();" },
              { file: "c.ts", line: 1, message: "gone", excerpt: "gone();" },
              { file: "c.ts", line: 3, message: "elsewhere", excerpt: "first();" },
              { file: "c.ts", line: 4, message: "rewritten", excerpt: 'rebased("x");' },
            ],
          };
        }`,
        "utf-8",
      );
      const dir = await project({ "c.ts": 'first();\nsecond();\nflagMe();\nrebased("./x");\n' });

      const result = await runCodemods(
        [
          {
            codemod: makeCodemod("test/detect", detectorPath, undefined, undefined, {
              prompt: "Fix.",
            }),
            scriptPath: detectorPath,
          },
          {
            codemod: makeCodemod("test/move", movePath, undefined, undefined, { prompt: "Merge." }),
            scriptPath: movePath,
          },
        ],
        dir,
        true,
      );
      await fs.promises.rm(detectorPath, { force: true });
      await fs.promises.rm(movePath, { force: true });

      expect(result.llmReviews).toEqual([
        {
          codemodId: "test/detect",
          prompt: "Fix.",
          files: ["merged.ts"],
          findings: [{ file: "merged.ts", line: 4, message: "flagged", excerpt: "flagMe();" }],
        },
        {
          codemodId: "test/move",
          prompt: "Merge.",
          files: ["merged.ts"],
          findings: [
            { file: "merged.ts", line: 1, message: "gone", excerpt: "gone();" },
            { file: "merged.ts", line: 2, message: "elsewhere", excerpt: "first();" },
            { file: "merged.ts", line: 3, message: "moved", excerpt: "second();" },
            { file: "merged.ts", line: 5, message: "rewritten", excerpt: 'rebased("x");' },
          ],
        },
      ]);
    });

    test("writes every file before deleting any", async () => {
      const dir = await project({ "a.ts": "oldFunc();\n", "c.ts": "oldFunc(2);\n" });
      const calls: string[] = [];
      using _write = vi.spyOn(fs.promises, "writeFile").mockImplementation(async (file) => {
        calls.push(`write ${path.relative(dir, file as string)}`);
      });
      using _rm = vi.spyOn(fs.promises, "rm").mockImplementation(async (file) => {
        calls.push(`rm ${path.relative(dir, String(file))}`);
      });

      await runCodemods(merge, dir, false);

      expect(calls).toEqual(["write a.ts", "write merged/b.ts", "rm c.ts"]);
    });
  });
});
