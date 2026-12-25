import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const currentDir = dirname(fileURLToPath(import.meta.url));
const configPath = resolve(currentDir, "integration/vitest.config.ts");
// Run the nested `vitest run` from the SDK package root (not src/) so the
// subprocess sees the package's `package.json` and `tsconfig.json` for
// module resolution and TS transforms.
const sdkDir = resolve(currentDir, "../..");

// Resolve the workspace's installed Vitest entry rather than relying on `npx`,
// which may perform online package resolution and slow down / destabilize CI.
const require = createRequire(import.meta.url);
const vitestPackageJson = require.resolve("vitest/package.json");
const vitestBin = resolve(dirname(vitestPackageJson), "vitest.mjs");

// Set the outer timeout above the subprocess's 30s, so a slow CI fails with its output.
test("blocked imports, globals removal, and allowed APIs all work", () => {
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [vitestBin, "run", "--config", configPath, "--reporter=default"],
    {
      cwd: sdkDir,
      encoding: "utf-8",
      timeout: 30_000,
      env: { ...process.env, FORCE_COLOR: "0" },
    },
  );
  expect(status, `${stdout}\n${stderr}`).toBe(0);
}, 60_000);
