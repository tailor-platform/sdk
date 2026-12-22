import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { pathToFileURL } from "node:url";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { flattenDiagnosticMessage } from "typescript/sync";
import { expect } from "vitest";
import { typeCheckDiagnostics } from "#/utils/test-helpers/type-check";

const sdkDir = path.resolve(import.meta.dirname, "../../..");

/**
 * Links this SDK package into `<dir>/node_modules/@tailor-platform/sdk`, so
 * files in `dir` import the built SDK as a consumer project does.
 * @param dir - Project directory
 */
export function linkSdk(dir: string): void {
  const scopeDir = path.join(dir, "node_modules/@tailor-platform");
  fs.mkdirSync(scopeDir, { recursive: true });
  fs.symlinkSync(sdkDir, path.join(scopeDir, "sdk"), "dir");
}

// `generate` rewrites zinfer's output after every build; the schemas it reads stay in the scan.
const notBuildInput =
  /\.test(-d)?\.ts$|(^|\/)(test-helpers|__test_fixtures__)\/|^src\/types\/[^/]+\.generated\.ts$/;

function expectSdkBuildCurrent(): void {
  const builtEntry = path.join(sdkDir, "dist/configure/index.d.mts");
  expect(fs.existsSync(builtEntry), "run `pnpm build` first: packages/sdk/dist is missing").toBe(
    true,
  );
  const builtAt = fs.statSync(builtEntry).mtimeMs;
  // git leaves out the ignored temporary files other tests write under src while this one runs.
  const newerSource = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "src"],
    { cwd: sdkDir, encoding: "utf8" },
  )
    .split("\0")
    .filter((file) => file.endsWith(".ts") && !notBuildInput.test(file))
    .find(
      (file) =>
        (fs.statSync(path.join(sdkDir, file), { throwIfNoEntry: false })?.mtimeMs ?? 0) > builtAt,
    );
  expect(
    newerSource,
    `run \`pnpm build\` first: ${newerSource} is newer than packages/sdk/dist`,
  ).toBeUndefined();
}

/**
 * Type-checks `files` in a new project that imports the built SDK as a
 * consumer project does, after checking that `dist` is not older than `src`.
 * @param files - File contents by path relative to the project
 * @returns Each diagnostic in `files`, as `<path>: TS<code> <message>`
 */
export function builtSdkDiagnostics(files: Record<string, string>): string[] {
  expectSdkBuildCurrent();
  using project = tempDir("tailor-consumer-project-");
  const { dir } = project;
  linkSdk(dir);
  const rootNames = Object.entries(files).map(([file, content]) => {
    const filePath = path.join(dir, file);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content);
    return filePath;
  });
  return typeCheckDiagnostics(rootNames)
    .filter((diagnostic) => diagnostic.fileName?.startsWith(dir))
    .map(
      (diagnostic) =>
        `${diagnostic.fileName?.slice(dir.length + 1)}: TS${diagnostic.code} ${flattenDiagnosticMessage(diagnostic, " ")}`,
    );
}

interface ImportBundleMainOptions {
  /** Directory whose `node_modules` receives the bundle; its imports resolve from there */
  dir: string;
  /** Bundled code exporting `main` */
  code: string;
}

/**
 * Writes bundled code to a new `.mjs` file and imports its `main`. Each call
 * writes a new file, so loading different code never returns an earlier
 * module from the ESM cache. The file goes under `node_modules`, which Vitest
 * leaves to Node: its transform would keep every one-off bundle in its disk cache.
 * @param options - Where to write the bundle and its code
 * @returns The bundle's `main` export
 */
export async function importBundleMain(
  options: ImportBundleMainOptions,
): Promise<(args: unknown) => Promise<unknown>> {
  const moduleDir = path.join(options.dir, "node_modules");
  fs.mkdirSync(moduleDir, { recursive: true });
  const file = path.join(moduleDir, `bundle-${randomUUID()}.mjs`);
  fs.writeFileSync(file, options.code);
  const { main } = await import(pathToFileURL(file).href);
  return main;
}
