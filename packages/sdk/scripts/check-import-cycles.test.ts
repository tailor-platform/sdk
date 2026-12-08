import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import { describe, expect, test } from "vitest";

const tsconfigWithPaths = (paths: Record<string, string[]>) =>
  JSON.stringify({ compilerOptions: { paths } });

/**
 * Run check-import-cycles on a package of its own.
 * @param tsconfig - The package's `tsconfig.json` text
 * @param files - Source of each file, keyed by its path under `src/`
 * @returns The script's exit status and output
 */
function checkImportCycles(tsconfig: string, files: Record<string, string>) {
  const root = tempDirForTest(".import-cycles-", { parent: import.meta.dirname });
  const copy = (file: string) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    copyFileSync(path.join(import.meta.dirname, "..", file), path.join(root, file));
  };
  copy("scripts/check-import-cycles.ts");
  copy("scripts/lib/scan-imports.js");
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ type: "module" }));
  writeFileSync(path.join(root, "tsconfig.json"), tsconfig);
  for (const [file, source] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, "src", file)), { recursive: true });
    writeFileSync(path.join(root, "src", file), source);
  }
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", path.join(root, "scripts/check-import-cycles.ts")],
    { encoding: "utf8" },
  );
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

describe("check-import-cycles", () => {
  test("follows a tsconfig path to the module it maps to, reading tsconfig.json as JSONC", () => {
    const { status, output } = checkImportCycles(
      `// comment\n${tsconfigWithPaths({ pkg: ["./src/a.ts"] })}`,
      {
        "a.ts": 'import { b } from "./b";\nexport const a = b;\n',
        "b.ts": 'import type { a } from "pkg";\nexport const b = 1;\nexport type A = typeof a;\n',
      },
    );
    expect(status).toBe(1);
    expect(output).toContain("Cycle of 2 modules:\n    src/a.ts\n    src/b.ts");
  });

  test.each([
    {
      reason: "a wildcard tsconfig path, which it cannot follow",
      tsconfig: tsconfigWithPaths({ "pkg/*": ["./src/*"] }),
      message: "check-import-cycles: tsconfig.json path `pkg/*` has a wildcard",
    },
    {
      reason: "a tsconfig.json that does not parse",
      tsconfig: '{ "compilerOptions": { "paths": {} } "x": 1 }',
      message: "check-import-cycles: tsconfig.json: ',' expected.",
    },
  ])("rejects $reason", ({ tsconfig, message }) => {
    const { status, output } = checkImportCycles(tsconfig, { "a.ts": "" });
    expect(status).toBe(1);
    expect(output).toContain(message);
  });
});
