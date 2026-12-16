import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { describe, expect, test } from "vitest";
import { brandedDefault } from "#/cli/test-helpers/workspace-config";

const packageDir = path.resolve(import.meta.dirname, "..");
const postinstallPath = path.join(packageDir, "postinstall.mjs");
const libPath = path.join(packageDir, "dist", "cli", "lib.mjs");

describe("postinstall", () => {
  test.each([
    {
      kind: "defineConfig()",
      source: `export default { name: "shop", env: { APP_ENV: "DEV" } };`,
      registryEntry: `shop: "unset";`,
    },
    {
      kind: "defineWorkspace()",
      source: brandedDefault(
        "workspace-config",
        `{
          env: { APP_ENV: "DEV" },
          db: { "main-db": { files: [] } },
          apps: { shop: { db: ["main-db"] } },
        }`,
      ),
      registryEntry: `workspace: "unset";`,
    },
  ])("writes tailor.d.ts next to a $kind config", ({ source, registryEntry }) => {
    expect(fs.existsSync(libPath), `${libPath} is missing: run pnpm build`).toBe(true);
    using tmp = tempDir("tailor-postinstall-");
    fs.writeFileSync(path.join(tmp.dir, "tailor.config.ts"), source);

    const result = spawnSync(process.execPath, [postinstallPath], {
      cwd: tmp.dir,
      env: { ...process.env, INIT_CWD: tmp.dir },
      encoding: "utf8",
    });

    const dtsPath = path.join(tmp.dir, "tailor.d.ts");
    expect(
      fs.existsSync(dtsPath),
      `${result.stdout}${result.stderr}\n(if dist is stale, run pnpm build)`,
    ).toBe(true);
    const dts = fs.readFileSync(dtsPath, "utf8");
    expect(dts).toContain("APP_ENV: string;");
    expect(dts).toContain(registryEntry);
    expect(result.stderr).toContain("Generated type definitions: tailor.d.ts");
  });

  test("prints why it could not write the type definitions", () => {
    expect(fs.existsSync(libPath), `${libPath} is missing: run pnpm build`).toBe(true);
    using tmp = tempDir("tailor-postinstall-");
    fs.writeFileSync(path.join(tmp.dir, "tailor.config.ts"), `export default { name: "shop" };`);

    const result = spawnSync(process.execPath, [postinstallPath], {
      cwd: tmp.dir,
      env: { ...process.env, INIT_CWD: tmp.dir, TAILOR_DTS_PATH: "/dev/null/x/types.d.ts" },
      encoding: "utf8",
    });

    expect(result.stderr).toContain("Error generating types");
    expect(result.stderr).toContain("ENOTDIR");
  });
});
