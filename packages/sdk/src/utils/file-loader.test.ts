import * as fs from "node:fs";
import { tempDir, tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { describe, expect, test, vi } from "vitest";
import { expectRemovalInFutureMajor } from "#/cli/test-helpers/removal-version";
import { loadFilesWithBaseDir, loadFilesWithIgnores } from "./file-loader";

// Delegates to the real implementation by default, so only the one test
// that needs fs.globSync to throw has to override it.
vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof fs>();
  return { ...original, globSync: vi.fn(original.globSync) };
});

describe("loadFilesWithIgnores and loadFilesWithBaseDir", () => {
  function makeDirWithFile(prefix: string, relativeFile: string): string {
    const dir = tempDirForTest(prefix);
    fs.mkdirSync(path.dirname(path.join(dir, relativeFile)), { recursive: true });
    fs.writeFileSync(path.join(dir, relativeFile), "export const marker = true;\n");
    return dir;
  }

  function writeFiles(dir: string, relativeFiles: string[]): void {
    for (const relativeFile of relativeFiles) {
      fs.mkdirSync(path.dirname(path.join(dir, relativeFile)), { recursive: true });
      fs.writeFileSync(path.join(dir, relativeFile), "export const marker = true;\n");
    }
  }

  test.each(["app", "[app] [old]", "x {a,b}", "{a}", "a*b", "a?b", "a@(b)", "a+(b)", "a!(b)"])(
    "applies files, ! patterns, and ignores in a config directory named %s, not in one its name matches",
    (name) => {
      const warnSpy = vi.fn();
      const parentDir = tempDirForTest("file-loader-dir-name-");
      const baseDir = path.join(parentDir, name);
      writeFiles(baseDir, ["src/a.ts", "src/ci-only.ts", "src/ignored.ts"]);
      for (const sibling of ["ab", "axb", "x a"]) {
        writeFiles(path.join(parentDir, sibling), ["src/other.ts"]);
      }

      const files = loadFilesWithIgnores(
        { files: ["./src/**/*.ts", "!./src/ci-only.ts"], ignores: ["./src/ignored.ts"] },
        baseDir,
        warnSpy,
      );
      expect(files).toEqual([path.join(baseDir, "src", "a.ts")]);
      expect(warnSpy).not.toHaveBeenCalled();
    },
  );

  test.each([
    { name: "app", pattern: "{./src,./other}/**/*.ts", expected: ["src/a.ts", "src/b/c.ts"] },
    { name: "app (1)", pattern: "{./src,./other}/**/*.ts", expected: ["src/a.ts", "src/b/c.ts"] },
    {
      name: "app (1)",
      pattern: "{.,shared}/*.type.ts",
      expected: ["shared/s.type.ts", "user.type.ts"],
    },
    { name: "x {a,b}", pattern: "./src/**/*.ts", expected: ["src/a.ts", "src/b/c.ts"] },
    { name: "x {a,b}", pattern: "./src/**/../*.ts", expected: ["src/a.ts"] },
  ])(
    "loads $expected for $pattern in $name, not files behind a symlink",
    ({ name, pattern, expected }) => {
      const baseDir = path.join(tempDirForTest("file-loader-normalize-"), name);
      writeFiles(baseDir, ["src/a.ts", "src/b/c.ts", "src/b/d/not-typescript"]);
      writeFiles(baseDir, ["shared/s.type.ts", "user.type.ts"]);
      const linkedDir = makeDirWithFile("file-loader-symlink-target-", "linked.ts");
      fs.symlinkSync(linkedDir, path.join(baseDir, "src", "link"));

      const files = loadFilesWithIgnores({ files: [pattern] }, baseDir, vi.fn());
      expect(files.toSorted()).toEqual(expected.map((file) => path.join(baseDir, file)));
    },
  );

  test.each(["app", "x {a,b}"])(
    "returns the directory that `.` or `..` names in %s, so that loading it fails instead of finding no files",
    (name) => {
      const parentDir = tempDirForTest("file-loader-dot-");
      const baseDir = path.join(parentDir, name);
      writeFiles(baseDir, ["a.ts"]);

      expect(loadFilesWithIgnores({ files: ["."] }, baseDir, vi.fn())).toEqual([baseDir]);
      expect(loadFilesWithIgnores({ files: [".."] }, baseDir, vi.fn())).toEqual([parentDir]);
    },
  );

  test("re-includes an excluded file with a later pattern, once", () => {
    const warnSpy = vi.fn();
    const baseDir = makeDirWithFile("file-loader-reinclude-", "src/a.ts");
    writeFiles(baseDir, ["src/internal/drop.ts", "src/internal/keep.ts"]);

    const files = loadFilesWithIgnores(
      { files: ["./src/**/*.ts", "!./src/internal/**", "./src/internal/keep.ts"] },
      baseDir,
      warnSpy,
    );
    expect(files.toSorted()).toEqual([
      path.join(baseDir, "src", "a.ts"),
      path.join(baseDir, "src", "internal", "keep.ts"),
    ]);
  });

  test("returns a file matched by several patterns once", () => {
    const warnSpy = vi.fn();
    const baseDir = makeDirWithFile("file-loader-overlap-", "src/a.ts");

    const files = loadFilesWithIgnores(
      { files: ["./src/**/*.ts", "./src/a.ts"] },
      baseDir,
      warnSpy,
    );
    expect(files).toEqual([path.join(baseDir, "src", "a.ts")]);
  });

  test("does not exclude files matched only by patterns after the ! pattern", () => {
    const warnSpy = vi.fn();
    const baseDir = makeDirWithFile("file-loader-negation-order-", "src/a.ts");

    const files = loadFilesWithIgnores(
      { files: ["!./src/a.ts", "./src/**/*.ts"] },
      baseDir,
      warnSpy,
    );
    expect(files).toEqual([path.join(baseDir, "src", "a.ts")]);
  });

  test.each([".test.ts", ".spec.ts"])(
    "includes %s files matched by a test-file pattern after the other patterns",
    (suffix) => {
      const warnSpy = vi.fn();
      const baseDir = makeDirWithFile("file-loader-test-pattern-", "src/a.ts");
      writeFiles(baseDir, ["src/a.test.ts", "src/a.spec.ts", `src/skip${suffix}`, "src/legacy.ts"]);

      const files = loadFilesWithIgnores(
        {
          files: [
            "./src/**/*.ts",
            `./src/**/*${suffix}`,
            `!./src/skip${suffix}`,
            "!./src/legacy.ts",
          ],
        },
        baseDir,
        warnSpy,
      );
      expect(files.toSorted()).toEqual(
        [path.join(baseDir, "src", "a.ts"), path.join(baseDir, "src", `a${suffix}`)].toSorted(),
      );
    },
  );

  test("includes test files when files has only test-file patterns", () => {
    const warnSpy = vi.fn();
    const baseDir = makeDirWithFile("file-loader-only-test-patterns-", "e2e/a.test.ts");

    const files = loadFilesWithIgnores({ files: ["./e2e/**/*.test.ts"] }, baseDir, warnSpy);
    expect(files).toEqual([path.join(baseDir, "e2e", "a.test.ts")]);
  });

  test.each([".test.ts", ".spec.ts"])(
    "includes %s files matched by a test-file pattern before another pattern",
    (suffix) => {
      const warnSpy = vi.fn();
      const baseDir = makeDirWithFile("file-loader-test-pattern-first-", "src/a.ts");
      writeFiles(baseDir, [`src/a${suffix}`, `src/skip${suffix}`, "lib/b.ts"]);

      expect(
        loadFilesWithIgnores(
          { files: [`./src/**/*${suffix}`, `!./src/skip${suffix}`, "./src/**/*.ts"] },
          baseDir,
          warnSpy,
        ).toSorted(),
      ).toEqual(
        [path.join(baseDir, "src", "a.ts"), path.join(baseDir, "src", `a${suffix}`)].toSorted(),
      );
      expect(
        loadFilesWithIgnores(
          { files: ["./src/**/*.ts", `./src/**/*${suffix}`, "./lib/**/*.ts"] },
          baseDir,
          warnSpy,
        ).toSorted(),
      ).toEqual(
        [
          path.join(baseDir, "lib", "b.ts"),
          path.join(baseDir, "src", "a.ts"),
          path.join(baseDir, "src", `a${suffix}`),
          path.join(baseDir, "src", `skip${suffix}`),
        ].toSorted(),
      );
    },
  );

  test("does not include test files with a brace pattern that does not end in .test.ts or .spec.ts", () => {
    const warnSpy = vi.fn();
    const baseDir = makeDirWithFile("file-loader-brace-test-pattern-", "ex/x.ts");
    writeFiles(baseDir, ["e2e/a.test.ts", "e2e/b.spec.ts"]);

    const files = loadFilesWithIgnores(
      { files: ["./ex/*.ts", "./e2e/*.{test,spec}.ts"] },
      baseDir,
      warnSpy,
    );
    expect(files).toEqual([path.join(baseDir, "ex", "x.ts")]);
  });

  test("applies ignores after a trailing test-file pattern", () => {
    const warnSpy = vi.fn();
    const baseDir = makeDirWithFile("file-loader-ignores-after-test-pattern-", "src/a.ts");
    writeFiles(baseDir, ["src/a.test.ts", "src/a.spec.ts"]);

    const files = loadFilesWithIgnores(
      { files: ["./src/**/*.ts", "./src/**/*.test.ts"], ignores: ["**/*.test.ts"] },
      baseDir,
      warnSpy,
    );
    expect(files.toSorted()).toEqual([
      path.join(baseDir, "src", "a.spec.ts"),
      path.join(baseDir, "src", "a.ts"),
    ]);
  });

  test("does not fall back when every non-! pattern is absolute", () => {
    const warnSpy = vi.fn();
    const cwdDir = makeDirWithFile("file-loader-absolute-negation-cwd-", "src/legacy.ts");
    using tmp = tempDir("file-loader-absolute-negation-base-");
    const emptyBaseDir = tmp.dir;
    const absolutePattern = path.join(emptyBaseDir, "src", "**", "*.ts");

    const originalCwd = process.cwd();
    process.chdir(cwdDir);
    try {
      const files = loadFilesWithIgnores(
        { files: [absolutePattern, "!./src/legacy.ts"] },
        emptyBaseDir,
        warnSpy,
      );
      expect(files).toEqual([]);
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      process.chdir(originalCwd);
    }
  });

  test("returns nothing without warning when files has only ! patterns", () => {
    const warnSpy = vi.fn();
    const cwdDir = makeDirWithFile("file-loader-only-negation-cwd-", "src/a.ts");
    using tmp = tempDir("file-loader-only-negation-base-");
    const emptyBaseDir = tmp.dir;

    const originalCwd = process.cwd();
    process.chdir(cwdDir);
    try {
      const files = loadFilesWithIgnores({ files: ["!./src/a.ts"] }, emptyBaseDir, warnSpy);
      expect(files).toEqual([]);
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      process.chdir(originalCwd);
    }
  });

  test("resolves file patterns relative to baseDir, not process.cwd()", () => {
    const warnSpy = vi.fn();
    const cwdDir = makeDirWithFile("file-loader-cwd-", "src/wrong.ts");
    const targetDir = makeDirWithFile("file-loader-target-", "src/correct.ts");

    const originalCwd = process.cwd();
    process.chdir(cwdDir);
    try {
      const files = loadFilesWithIgnores({ files: ["./src/**/*.ts"] }, targetDir, warnSpy);
      expect(files).toEqual([path.join(targetDir, "src", "correct.ts")]);
    } finally {
      process.chdir(originalCwd);
    }
  });

  test("falls back to process.cwd() when baseDir matches nothing", () => {
    const warnSpy = vi.fn();
    const cwdDir = makeDirWithFile("file-loader-cwd-fallback-", "src/legacy.ts");
    using tmp = tempDir("file-loader-empty-");
    const emptyBaseDir = tmp.dir;

    const originalCwd = process.cwd();
    process.chdir(cwdDir);
    try {
      const files = loadFilesWithIgnores({ files: ["./src/**/*.ts"] }, emptyBaseDir, warnSpy);
      expect(files).toEqual([path.join(process.cwd(), "src", "legacy.ts")]);
    } finally {
      process.chdir(originalCwd);
    }
  });

  test.each([
    { name: "app", expected: ["src/a.ts", "src/b.ts"] },
    { name: "app (1)", expected: ["src/a.ts", "src/b.ts"] },
    { name: "app [old]", expected: ["src/a.ts"] },
  ])(
    "loads $expected when a config in $name falls back to a process.cwd() named {a}",
    ({ name, expected }) => {
      const parentDir = tempDirForTest("file-loader-cwd-name-");
      const baseDir = path.join(parentDir, name);
      const cwdDir = path.join(parentDir, "{a}");
      writeFiles(cwdDir, ["src/a.ts", "src/b.ts"]);

      const originalCwd = process.cwd();
      process.chdir(cwdDir);
      try {
        const config = { files: ["./src/*.ts", "!./src/b.ts"] };
        const files = loadFilesWithIgnores(config, baseDir, vi.fn());
        expect(files.toSorted()).toEqual(expected.map((file) => path.join(process.cwd(), file)));
      } finally {
        process.chdir(originalCwd);
      }
    },
  );

  test("warns when falling back to process.cwd(), naming a future removal major", async () => {
    const warnSpy = vi.fn();
    const cwdDir = makeDirWithFile("file-loader-cwd-warn-", "src/legacy.ts");
    using tmp = tempDir("file-loader-empty-warn-");
    const emptyBaseDir = tmp.dir;

    const originalCwd = process.cwd();
    process.chdir(cwdDir);
    try {
      loadFilesWithIgnores({ files: ["./src/**/*.ts"] }, emptyBaseDir, warnSpy);
      expect(warnSpy).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(emptyBaseDir));
      await expectRemovalInFutureMajor(warnSpy.mock.calls[0]?.[0] ?? "");
    } finally {
      process.chdir(originalCwd);
    }
  });

  test("warns only once when called repeatedly for the same baseDir, while loadFilesWithBaseDir reports the fallback on every load with the directory and the patterns", () => {
    const warnSpy = vi.fn();
    const report = vi.fn();
    const cwdDir = makeDirWithFile("file-loader-dedupe-cwd-", "src/legacy.ts");
    using tmp = tempDir("file-loader-dedupe-empty-");
    const emptyBaseDir = tmp.dir;

    const originalCwd = process.cwd();
    process.chdir(cwdDir);
    try {
      loadFilesWithIgnores({ files: ["./src/**/*.ts"] }, emptyBaseDir, warnSpy);
      loadFilesWithIgnores({ files: ["./src/**/*.ts"] }, emptyBaseDir, warnSpy);
      loadFilesWithIgnores({ files: ["./src/**/*.ts"] }, emptyBaseDir, warnSpy);
      loadFilesWithBaseDir({ files: ["./src/**/*.ts"] }, emptyBaseDir, report);
      loadFilesWithBaseDir({ files: ["./src/**/*.ts"] }, emptyBaseDir, report);
      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      process.chdir(originalCwd);
    }

    const warning = {
      kind: "cwdFallback",
      message:
        `No files matched "./src/**/*.ts" relative to "${emptyBaseDir}"; falling back to ` +
        `process.cwd(). Update this config's file patterns to be relative to its own directory; ` +
        `this fallback will be removed in v3.`,
      baseDir: emptyBaseDir,
      patterns: ["./src/**/*.ts"],
    };
    expect(report.mock.calls).toEqual([[warning], [warning]]);
  });

  test.each([true, false])("warns once per destination (shared first: %s)", (sharedFirst) => {
    const warnSpy = vi.fn();
    const sharedWarn = vi.fn();
    const cwdDir = makeDirWithFile("file-loader-destinations-cwd-", "src/legacy.ts");
    using tmp = tempDir("file-loader-destinations-base-");
    const baseDir = tmp.dir;
    const config = { files: ["./src/**/*.ts"] };
    const loaders = [
      () => loadFilesWithIgnores(config, baseDir, sharedWarn),
      () => loadFilesWithIgnores(config, baseDir, warnSpy),
    ];
    const originalCwd = process.cwd();
    process.chdir(cwdDir);
    try {
      for (const load of sharedFirst ? loaders : loaders.toReversed()) {
        for (let i = 0; i < 2; i++) {
          expect(load()).toEqual([path.join(process.cwd(), "src/legacy.ts")]);
        }
      }
      expect(sharedWarn).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      process.chdir(originalCwd);
    }
  });

  test("warns again for a different pattern set sharing the same baseDir", () => {
    const warnSpy = vi.fn();
    const cwdDir = makeDirWithFile("file-loader-dedupe-patterns-cwd-", "src/legacy.ts");
    fs.mkdirSync(path.join(cwdDir, "other"), { recursive: true });
    fs.writeFileSync(path.join(cwdDir, "other", "legacy.ts"), "export const legacy = true;\n");
    using tmp = tempDir("file-loader-dedupe-patterns-");
    const emptyBaseDir = tmp.dir;

    const originalCwd = process.cwd();
    process.chdir(cwdDir);
    try {
      loadFilesWithIgnores({ files: ["./src/**/*.ts"] }, emptyBaseDir, warnSpy);
      loadFilesWithIgnores({ files: ["./other/**/*.ts"] }, emptyBaseDir, warnSpy);
      expect(warnSpy).toHaveBeenCalledTimes(2);
    } finally {
      process.chdir(originalCwd);
    }
  });

  test("does not warn when baseDir itself matches", () => {
    const warnSpy = vi.fn();
    const targetDir = makeDirWithFile("file-loader-no-warn-", "src/correct.ts");

    loadFilesWithIgnores({ files: ["./src/**/*.ts"] }, targetDir, warnSpy);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test("returns immediately without warning when files is empty, even if baseDir differs from cwd", () => {
    const warnSpy = vi.fn();
    using tmp = tempDir("file-loader-empty-patterns-");
    const emptyBaseDir = tmp.dir;

    const files = loadFilesWithIgnores({ files: [] }, emptyBaseDir, warnSpy);
    expect(files).toEqual([]);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test("does not warn or fall back when every pattern is already absolute", () => {
    const warnSpy = vi.fn();
    const cwdDir = makeDirWithFile("file-loader-absolute-cwd-", "src/legacy.ts");
    using tmp = tempDir("file-loader-absolute-base-");
    const emptyBaseDir = tmp.dir;
    const absolutePattern = path.join(emptyBaseDir, "src", "**", "*.ts");

    const originalCwd = process.cwd();
    process.chdir(cwdDir);
    try {
      const files = loadFilesWithIgnores({ files: [absolutePattern] }, emptyBaseDir, warnSpy);
      expect(files).toEqual([]);
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      process.chdir(originalCwd);
    }
  });

  test("applies default ignores to files matched by a pattern that escapes baseDir", () => {
    const warnSpy = vi.fn();
    const targetDir = makeDirWithFile("file-loader-escaping-target-", "src/correct.ts");
    fs.writeFileSync(
      path.join(targetDir, "src", "correct.test.ts"),
      "export const marker = true;\n",
    );
    using tmp = tempDir("file-loader-escaping-base-");
    const baseDir = tmp.dir;
    const escapingPattern = path.join(targetDir, "src", "**", "*.ts");

    const files = loadFilesWithIgnores({ files: [escapingPattern] }, baseDir, warnSpy);
    expect(files).toEqual([path.join(targetDir, "src", "correct.ts")]);
  });

  test("does not fall back when baseDir matches something that is entirely filtered out by ignores", () => {
    const warnSpy = vi.fn();
    // baseDir has a match for the pattern, but it's a default-ignored test file.
    const baseDir = makeDirWithFile("file-loader-all-ignored-", "src/foo.test.ts");
    // cwd has an unrelated, non-ignored file that must NOT leak in via a wrongful fallback.
    const cwdDir = makeDirWithFile("file-loader-unrelated-cwd-", "src/bar.ts");

    const originalCwd = process.cwd();
    process.chdir(cwdDir);
    try {
      const files = loadFilesWithIgnores({ files: ["./src/**/*.ts"] }, baseDir, warnSpy);
      expect(files).toEqual([]);
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      process.chdir(originalCwd);
    }
  });

  test("does not fall back when a files pattern throws while globbing, even if baseDir has no other matches, and reports the glob failure with the pattern, its directory, and the error", () => {
    const report = vi.fn();
    using tmp = tempDir("file-loader-throwing-pattern-");
    const baseDir = tmp.dir;
    // cwd has an unrelated file that must NOT leak in via a wrongful fallback.
    const cwdDir = makeDirWithFile("file-loader-unrelated-cwd-throw-", "src/bar.ts");

    // Simulate a glob failure directly, rather than relying on OS-specific
    // fs.globSync behavior for a malformed pattern (e.g. a null byte throws
    // on macOS but not on Linux).
    vi.mocked(fs.globSync).mockImplementationOnce(() => {
      throw new Error("simulated glob failure");
    });

    const originalCwd = process.cwd();
    process.chdir(cwdDir);
    try {
      const loaded = loadFilesWithBaseDir({ files: ["./src/**/*.ts"] }, baseDir, report);
      expect(loaded).toEqual({ files: [], baseDir });
      expect(report.mock.calls).toEqual([
        [
          {
            kind: "globFailed",
            message: 'Failed to glob pattern "./src/**/*.ts": Error: simulated glob failure',
            pattern: "./src/**/*.ts",
            baseDir,
            error: "Error: simulated glob failure",
          },
        ],
      ]);
    } finally {
      process.chdir(originalCwd);
    }
  });
});
