import * as fs from "node:fs";
import { makeTempDir, tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { describe, expect, test, vi } from "vitest";
import { collectWarnings } from "#/cli/errors/warnings";
import { expectRemovalInFutureMajor } from "#/cli/test-helpers/removal-version";
import { logger } from "#/cli/ui/logger";
import { resolveTSConfigWithFallback } from "./resolve-tsconfig";

describe("resolveTSConfigWithFallback", () => {
  function makeDirWithTsconfig(prefix: string): string {
    const dir = tempDirForTest(prefix);
    fs.writeFileSync(path.join(dir, "tsconfig.json"), "{}\n");
    return dir;
  }

  // A tsconfig-less directory tree, so resolveTSConfig(baseDir) genuinely
  // finds nothing while walking up baseDir's own ancestry.
  function makeIsolatedBaseDir(prefix: string): string {
    const root = tempDirForTest(`${prefix}-root-`);
    return makeTempDir("no-tsconfig-", { parent: root });
  }

  test("resolves the tsconfig from baseDir when one exists there", async () => {
    const baseDir = makeDirWithTsconfig("resolve-tsconfig-basedir-");
    const tsconfig = await resolveTSConfigWithFallback(baseDir);
    expect(tsconfig).toBe(path.join(baseDir, "tsconfig.json"));
  });

  test("falls back to process.cwd() when baseDir has no tsconfig anywhere in its ancestry", async () => {
    const baseDir = makeIsolatedBaseDir("resolve-tsconfig-fallback");

    const cwdDir = makeDirWithTsconfig("resolve-tsconfig-cwd-");
    const originalCwd = process.cwd();
    process.chdir(cwdDir);
    try {
      const tsconfig = await resolveTSConfigWithFallback(baseDir);
      expect(tsconfig).toBe(path.join(cwdDir, "tsconfig.json"));
    } finally {
      process.chdir(originalCwd);
    }
  });

  test("warns when falling back to process.cwd(), naming a future removal major", async () => {
    using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const baseDir = makeIsolatedBaseDir("resolve-tsconfig-warn");

    const cwdDir = makeDirWithTsconfig("resolve-tsconfig-warn-cwd-");
    const originalCwd = process.cwd();
    process.chdir(cwdDir);
    try {
      await resolveTSConfigWithFallback(baseDir);
      expect(warnSpy).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(baseDir));
      await expectRemovalInFutureMajor(warnSpy.mock.calls[0]?.[0] ?? "");
    } finally {
      process.chdir(originalCwd);
    }
  });

  test("warns only once when called repeatedly for the same baseDir", async () => {
    using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const baseDir = makeIsolatedBaseDir("resolve-tsconfig-dedupe");

    const cwdDir = makeDirWithTsconfig("resolve-tsconfig-dedupe-cwd-");
    const originalCwd = process.cwd();
    process.chdir(cwdDir);
    try {
      const first = await collectWarnings(async () => {
        await resolveTSConfigWithFallback(baseDir);
        await resolveTSConfigWithFallback(baseDir);
      });
      const second = await collectWarnings(() => resolveTSConfigWithFallback(baseDir));
      expect(warnSpy).toHaveBeenCalledTimes(1);
      const warning = {
        type: "tsconfigCwdFallback",
        message: warnSpy.mock.calls[0]?.[0],
        context: { baseDir },
      };
      expect(warning.message).toBe(
        `No tsconfig found from "${baseDir}"; falling back to the tsconfig resolved from ` +
          `process.cwd(). Move (or extend) a tsconfig into this directory; this fallback ` +
          `will be removed in v3.`,
      );
      expect(first.warnings).toEqual([warning]);
      expect(second.warnings).toEqual([warning]);
    } finally {
      process.chdir(originalCwd);
    }
  });

  test("returns undefined without warning when no tsconfig exists anywhere", async () => {
    using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const baseDir = makeIsolatedBaseDir("resolve-tsconfig-none");

    const originalCwd = process.cwd();
    process.chdir(baseDir);
    try {
      const tsconfig = await resolveTSConfigWithFallback(baseDir);
      expect(tsconfig).toBeUndefined();
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      process.chdir(originalCwd);
    }
  });
});
