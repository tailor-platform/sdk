import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { onTestFinished } from "vitest";

/**
 * Creates an empty directory under the OS temp directory and returns its real
 * path, which matches the paths bundlers and `process.cwd()` report even where
 * the temp directory sits behind a symlink (macOS's `/var` → `/private/var`).
 * The caller removes it.
 * @param prefix - Prefix for the temporary directory name
 * @returns Real path of the new directory
 */
export function makeTempDir(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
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
 * @returns A `Disposable` exposing `dir`; removes the directory on dispose
 */
export function tempDir(prefix: string): Disposable & { readonly dir: string } {
  // Avoid `DisposableStack` — not in Node 22 (V8 12.4), which the SDK supports
  // (`engines.node: >=22`). `Symbol.dispose` is available since Node 20.4.
  const dir = makeTempDir(prefix);
  return {
    dir,
    [Symbol.dispose]() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * Creates a temporary directory with {@link tempDir} and removes it when the
 * current test finishes. Call it in a test, a `beforeEach`, or an
 * `aroundEach`; `onTestFinished` throws in a `beforeAll` or an `aroundAll`.
 * @param prefix - Prefix for the temporary directory name
 * @returns Real path of the new directory
 */
export function tempDirForTest(prefix: string): string {
  const tmp = tempDir(prefix);
  onTestFinished(() => {
    tmp[Symbol.dispose]();
  });
  return tmp.dir;
}
