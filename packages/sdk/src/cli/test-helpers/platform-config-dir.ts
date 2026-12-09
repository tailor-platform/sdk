import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { onTestFinished } from "vitest";

/**
 * Points the CLI's per-user files at a new temporary `XDG_CONFIG_HOME` until the current test
 * finishes. Call it in a test, a `beforeEach`, or an `aroundEach`, before anything writes the
 * config: `aroundEach` runs before `beforeEach`, so a suite that seeds in `aroundEach` calls it
 * there.
 * @returns The `tailor-platform` directory the CLI now uses (not created)
 */
export function tempPlatformConfigDirForTest(): string {
  const xdgConfigHome = tempDirForTest("tailor-xdg-");
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = xdgConfigHome;
  onTestFinished(() => {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previous;
  });
  return path.join(xdgConfigHome, "tailor-platform");
}
