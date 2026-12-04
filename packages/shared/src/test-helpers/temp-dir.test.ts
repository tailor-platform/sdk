import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { makeTempDir, tempDir, tempDirForTest } from "./temp-dir";

function symlinkedDir(): Disposable & { readonly realDir: string; readonly linkDir: string } {
  const realDir = makeTempDir("shared-real-dir-");
  const linkDir = `${realDir}-link`;
  fs.symlinkSync(realDir, linkDir);
  return {
    realDir,
    linkDir,
    [Symbol.dispose]() {
      fs.unlinkSync(linkDir);
      fs.rmSync(realDir, { recursive: true, force: true });
    },
  };
}

describe.each([
  {
    name: "makeTempDir",
    allocate: (prefix: string) => {
      const dir = makeTempDir(prefix);
      onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
      return dir;
    },
  },
  {
    name: "tempDir",
    allocate: (prefix: string) => {
      const tmp = tempDir(prefix);
      onTestFinished(() => tmp[Symbol.dispose]());
      return tmp.dir;
    },
  },
  { name: "tempDirForTest", allocate: tempDirForTest },
])("$name", ({ allocate }) => {
  test("returns the real path of a new directory when the OS temp directory is a symlink", () => {
    using parent = symlinkedDir();
    for (const name of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(name, parent.linkDir);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });

    const dir = allocate("shared-temp-dir-");

    expect(path.dirname(dir)).toBe(parent.realDir);
    expect(fs.statSync(dir).isDirectory()).toBe(true);
  });
});

describe("tempDir", () => {
  test("leaves the process CWD unchanged", () => {
    const cwd = process.cwd();
    using _tmp = tempDir("shared-temp-dir-cwd-");

    expect(process.cwd()).toBe(cwd);
  });
});

describe("tempDirForTest", () => {
  test("removes the directory once the test finishes", () => {
    let dir = "";
    // onTestFinished runs callbacks last-registered first, so this check runs after the removal.
    onTestFinished(() => {
      expect(fs.existsSync(dir)).toBe(false);
    });

    dir = tempDirForTest("shared-temp-dir-for-test-");

    expect(fs.statSync(dir).isDirectory()).toBe(true);
  });
});
