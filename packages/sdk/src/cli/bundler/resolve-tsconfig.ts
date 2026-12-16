import { resolveTSConfig } from "pkg-types";
import { reportWarning } from "#/cli/errors/warnings";

/**
 * Resolve the nearest tsconfig.json for baseDir, falling back to the tsconfig
 * resolved from the invocation cwd when baseDir's own ancestry has none.
 * @param baseDir - Directory to resolve the tsconfig against
 * @returns Absolute path to the resolved tsconfig.json, or undefined if none was found
 */
export async function resolveTSConfigWithFallback(baseDir: string): Promise<string | undefined> {
  const tsconfig = await tryResolve(baseDir);
  if (tsconfig || baseDir === process.cwd()) {
    return tsconfig;
  }

  // v1 compatibility fallback: pre-existing configs may rely on a tsconfig
  // discoverable from the invocation cwd rather than baseDir.
  const fallback = await tryResolve(process.cwd());
  if (fallback) {
    // Called once per bundler and service, so one run resolves the same baseDir several times.
    reportWarning(
      {
        type: "tsconfigCwdFallback",
        message:
          `No tsconfig found from "${baseDir}"; falling back to the tsconfig resolved from ` +
          `process.cwd(). Move (or extend) a tsconfig into this directory; this fallback ` +
          `will be removed in v3.`,
        context: { baseDir },
      },
      { onceKey: `tsconfigCwdFallback:${baseDir}` },
    );
  }
  return fallback;
}

async function tryResolve(dir: string): Promise<string | undefined> {
  try {
    return await resolveTSConfig(dir);
  } catch {
    return undefined;
  }
}
