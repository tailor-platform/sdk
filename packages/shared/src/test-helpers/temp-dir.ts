import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { onTestFinished, vi } from "vitest";

export type TempDirOptions = {
  /**
   * Existing directory to create the new directory in, instead of the OS temp
   * directory: for a test whose files must resolve modules from inside the
   * package, pass `import.meta.dirname`.
   */
  parent?: string;
};

/**
 * Creates an empty directory under the OS temp directory (or `parent`) and
 * returns its real path, which matches the paths bundlers and `process.cwd()`
 * report even where the parent sits behind a symlink (macOS's `/var` →
 * `/private/var`). The caller removes it with {@link removeTempDir}, unless it
 * sits inside a directory that another helper removes.
 * @param prefix - Prefix for the temporary directory name
 * @param options - Where to create the directory
 * @returns Real path of the new directory
 */
export function makeTempDir(prefix: string, options?: TempDirOptions): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(options?.parent ?? os.tmpdir(), prefix)));
}

/**
 * Removes a directory that {@link makeTempDir} created, with everything in it.
 * Does nothing when it is already gone.
 * @param dir - Directory to remove
 */
export function removeTempDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

/**
 * Creates a temporary directory with {@link makeTempDir} for the lifetime of
 * the returned disposable. Unlike `tempCwd`, the process CWD is left untouched.
 * Use with `using` in a test, an `aroundEach`, or an `aroundAll`:
 *
 * ```ts
 * aroundAll(async (runSuite) => {
 *   using tmp = tempDir("workflow-lint-");
 *   dir = tmp.dir;
 *   await runSuite();
 * });
 * ```
 * @param prefix - Prefix for the temporary directory name
 * @param options - Where to create the directory
 * @returns A `Disposable` exposing `dir`; removes the directory on dispose
 */
export function tempDir(
  prefix: string,
  options?: TempDirOptions,
): Disposable & { readonly dir: string } {
  // Avoid `DisposableStack` — not in Node 22 (V8 12.4), which the SDK supports
  // (`engines.node: >=22`). `Symbol.dispose` is available since Node 20.4.
  const dir = makeTempDir(prefix, options);
  return {
    dir,
    [Symbol.dispose]() {
      removeTempDir(dir);
    },
  };
}

/**
 * Creates a temporary directory with {@link tempDir} and removes it when the
 * current test finishes. Call it in a test, a `beforeEach`, or an
 * `aroundEach`; `onTestFinished` throws in a `beforeAll` or an `aroundAll`.
 * @param prefix - Prefix for the temporary directory name
 * @param options - Where to create the directory
 * @returns Real path of the new directory
 */
export function tempDirForTest(prefix: string, options?: TempDirOptions): string {
  const tmp = tempDir(prefix, options);
  onTestFinished(() => {
    tmp[Symbol.dispose]();
  });
  return tmp.dir;
}

/**
 * Points `os.tmpdir()` at an existing directory on every platform through
 * `vi.stubEnv`, which the caller undoes with `vi.unstubAllEnvs()`.
 * @param dir - Existing directory for `os.tmpdir()` to return
 */
export function stubOsTempDir(dir: string): void {
  for (const name of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(name, dir);
}
