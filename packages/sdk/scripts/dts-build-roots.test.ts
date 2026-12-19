import { execFileSync } from "node:child_process";
import { existsSync, globSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import type { UserConfigExport } from "tsdown";

const packagesDir = path.resolve(import.meta.dirname, "../..");

const tsc = fileURLToPath(new URL("./bin/tsc", import.meta.resolve("typescript/package.json")));

function rootFiles(tsconfig: string): string[] {
  const output = execFileSync(process.execPath, [tsc, "--showConfig", "--project", tsconfig], {
    encoding: "utf8",
  });
  const { files } = JSON.parse(output) as { files: string[] };
  return files.map((file) => path.resolve(path.dirname(tsconfig), file));
}

const eagerDtsBuilds = (
  await Promise.all(
    readdirSync(packagesDir)
      .map((name) => path.join(packagesDir, name))
      .filter((packageDir) => existsSync(path.join(packageDir, "tsdown.config.ts")))
      .map(async (packageDir) => {
        const { default: exported } = (await import(path.join(packageDir, "tsdown.config.ts"))) as {
          default: UserConfigExport;
        };
        const resolved = await exported;
        if (typeof resolved === "function") {
          throw new Error(
            `${packageDir}/tsdown.config.ts exports a function, which this test cannot read`,
          );
        }
        return [resolved].flat().flatMap((config) => {
          if (typeof config.dts !== "object" || config.dts.tsc?.eager !== true) return [];
          if (typeof config.tsconfig !== "string") {
            throw new Error(`${packageDir}/tsdown.config.ts builds declarations with no tsconfig`);
          }
          const dtsConfig = config.dts.tsconfig ?? config.tsconfig;
          if (typeof dtsConfig !== "string") {
            throw new Error(`${packageDir}/tsdown.config.ts needs a declaration tsconfig file`);
          }
          return [
            {
              name: path.basename(packageDir),
              packageDir,
              tsconfig: path.resolve(packageDir, config.tsconfig),
              roots: new Set(rootFiles(path.resolve(packageDir, dtsConfig))),
            },
          ];
        });
      }),
  )
).flat();

test("the eager declaration builds include the SDK's", () => {
  expect(eagerDtsBuilds.map(({ name }) => name)).toContain("sdk");
});

test.each(eagerDtsBuilds)(
  "$name: the declaration build's program keeps every file of its tsconfig as a root",
  ({ tsconfig, roots }) => {
    expect(rootFiles(tsconfig).filter((file) => !roots.has(file))).toEqual([]);
  },
);

test.each(eagerDtsBuilds)(
  "$name: the declaration build's program has every shared source as a root",
  ({ packageDir, roots }) => {
    const sharedDir = realpathSync(path.join(packageDir, "node_modules/@tailor-platform/shared"));
    const sharedSources = globSync("src/**/*.ts", { cwd: sharedDir })
      .filter((file) => !file.endsWith(".test.ts"))
      .map((file) => path.join(sharedDir, file));
    expect(sharedSources).not.toEqual([]);
    expect(
      sharedSources.filter((file) => !roots.has(file)),
      "rolldown-plugin-dts creates another whole program for each emitted file that is not a root",
    ).toEqual([]);
  },
);
