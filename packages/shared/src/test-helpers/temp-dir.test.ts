import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import {
  makeTempDir,
  removeTempDir,
  stubOsTempDir,
  tempDir,
  tempDirForTest,
  type TempDirOptions,
} from "./temp-dir";

const osTempDirVariables = () => ({
  TMPDIR: process.env.TMPDIR,
  TMP: process.env.TMP,
  TEMP: process.env.TEMP,
});

function symlinkedDir(): Disposable & { readonly realDir: string; readonly linkDir: string } {
  const realDir = makeTempDir("shared-real-dir-");
  const linkDir = `${realDir}-link`;
  fs.symlinkSync(realDir, linkDir);
  return {
    realDir,
    linkDir,
    [Symbol.dispose]() {
      fs.unlinkSync(linkDir);
      removeTempDir(realDir);
    },
  };
}

describe.each([
  {
    name: "makeTempDir",
    allocate: (prefix: string, options?: TempDirOptions) => {
      const dir = makeTempDir(prefix, options);
      onTestFinished(() => removeTempDir(dir));
      return dir;
    },
  },
  {
    name: "tempDir",
    allocate: (prefix: string, options?: TempDirOptions) => {
      const tmp = tempDir(prefix, options);
      onTestFinished(() => tmp[Symbol.dispose]());
      return tmp.dir;
    },
  },
  { name: "tempDirForTest", allocate: tempDirForTest },
])("$name", ({ allocate }) => {
  test("returns the real path of a new directory under a symlinked parent", () => {
    using parent = symlinkedDir();

    const dir = allocate("shared-temp-dir-", { parent: parent.linkDir });

    expect(path.dirname(dir)).toBe(parent.realDir);
    expect(fs.statSync(dir).isDirectory()).toBe(true);
  });

  test("returns the real path of a new directory when the OS temp directory is a symlink", () => {
    using parent = symlinkedDir();
    stubOsTempDir(parent.linkDir);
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

describe("stubOsTempDir", () => {
  test("sets every variable os.tmpdir() reads to the directory until the env stubs are undone", () => {
    const before = osTempDirVariables();
    const dir = tempDirForTest("shared-os-temp-dir-");

    stubOsTempDir(dir);
    const stubbed = osTempDirVariables();
    vi.unstubAllEnvs();

    expect(stubbed).toEqual({ TMPDIR: dir, TMP: dir, TEMP: dir });
    expect(osTempDirVariables()).toEqual(before);
  });
});
