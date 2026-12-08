import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import { describe, expect, test } from "vitest";

const packageRoot = path.resolve(import.meta.dirname, "..");
const oxlintBin = path.join(packageRoot, "node_modules/.bin/oxlint");

type Override = { files: string[]; excludeFiles?: string[]; rules?: Record<string, unknown> };
const config = JSON.parse(readFileSync(path.join(packageRoot, ".oxlintrc.json"), "utf8")) as {
  overrides: Override[];
};

/**
 * Lint files with the `no-restricted-imports` settings of the package's
 * `.oxlintrc.json` overrides, in their order, and no other rule.
 * @param files - Source of each file, keyed by its path relative to the package
 * @returns Each `file:line` with a `no-restricted-imports` diagnostic
 */
function restrictedImports(files: Record<string, string>): string[] {
  using tmp = tempDir("oxlintrc-restricted-imports-");
  const overrides = config.overrides
    .filter((override) => override.rules?.["no-restricted-imports"] !== undefined)
    .map(({ files: globs, excludeFiles, rules }) => ({
      files: globs,
      ...(excludeFiles && { excludeFiles }),
      rules: { "no-restricted-imports": rules?.["no-restricted-imports"] },
    }));
  writeFileSync(
    path.join(tmp.dir, ".oxlintrc.json"),
    JSON.stringify({ plugins: [], categories: { correctness: "off" }, overrides }),
  );
  for (const [file, source] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(tmp.dir, file)), { recursive: true });
    writeFileSync(path.join(tmp.dir, file), `${source}\n`);
  }
  const result = spawnSync(oxlintBin, ["-f", "json", ...Object.keys(files)], {
    cwd: tmp.dir,
    encoding: "utf8",
  });
  expect(result.error).toBeUndefined();
  expect(result.stderr).toBe("");
  const { diagnostics } = JSON.parse(result.stdout) as {
    diagnostics: { code: string; filename: string; labels: { span: { line: number } }[] }[];
  };
  const lines = diagnostics
    .filter(({ code }) => code === "eslint(no-restricted-imports)")
    .map(({ filename, labels }) => `${filename}:${labels[0]?.span.line}`);
  return [...new Set(lines)].toSorted();
}

describe(".oxlintrc.json no-restricted-imports overrides", () => {
  test("the plugin manager keeps the plugin module restrictions; its exceptions are line-scoped", () => {
    const manager = "src/plugin/manager.ts";
    expect(
      restrictedImports({
        [manager]: [
          'import { db } from "#/configure/services/tailordb/index";',
          'import type { TailorTypePermission } from "#/configure/services/tailordb/permission";',
          'import type { TailorAnyDBField } from "#/configure/services/tailordb/types";',
          'import { t } from "#/configure/types/type";',
          'import { db as schemaDb } from "#/configure/services/tailordb/schema";',
          'import { logger } from "#/cli/ui/logger";',
          'import { kyselyTypePlugin } from "#/plugin/builtin/kysely-type";',
          "export const used = [db, t, schemaDb, logger, kyselyTypePlugin];",
        ].join("\n"),
      }),
    ).toEqual([1, 2, 4, 5, 6, 7].map((line) => `${manager}:${line}`));
  });

  test("built-in plugins may import configure but not cli", () => {
    const plugin = "src/plugin/builtin/seed/index.ts";
    expect(
      restrictedImports({
        [plugin]: [
          'import { db } from "#/configure/services/tailordb/schema";',
          'import { logger } from "#/cli/ui/logger";',
          "export const used = [db, logger];",
        ].join("\n"),
      }),
    ).toEqual([`${plugin}:2`]);
  });

  test("the logger keeps the cli module restrictions; its exceptions are line-scoped", () => {
    const logger = "src/cli/ui/logger.ts";
    expect(
      restrictedImports({
        [logger]: [
          'import { stripVTControlCharacters } from "node:util";',
          'import { db } from "#/configure/services/tailordb/schema";',
          'import path from "node:path";',
          "export const used = [stripVTControlCharacters, db, path];",
        ].join("\n"),
      }),
    ).toEqual([1, 2, 3].map((line) => `${logger}:${line}`));
  });

  test("pure type modules may not import cli, even type-only", () => {
    const files = [
      "src/plugin/types.ts",
      "src/configure/services/auth/types.ts",
      "src/parser/service/tailordb/types.ts",
    ];
    expect(
      restrictedImports(
        Object.fromEntries(
          files.map((file) => [
            file,
            'import type { OperatorClient } from "#/cli/platform/client";\nexport type Client = OperatorClient;',
          ]),
        ),
      ),
    ).toEqual(files.map((file) => `${file}:1`).toSorted());
  });

  test("pure type modules keep their layer's boundaries: across one, only pure type modules", () => {
    const sources = {
      "src/plugin/types.ts": [
        'import type { TailorAnyDBType } from "#/configure/services/tailordb/index";',
        'import type { TailorAnyDBField } from "#/configure/services/tailordb/types";',
        'import type { SeedPluginOptions } from "#/plugin/builtin/seed/index";',
      ],
      "src/configure/services/auth/types.ts": [
        'import type { AuthSchema } from "#/parser/service/auth/index";',
        'import type { AuthConfig } from "#/parser/service/auth/types";',
        'import type { Plugin } from "#/plugin/types";',
        'import type { PluginManager } from "#/plugin/manager";',
        'import type { Assert } from "#/utils/assert";',
        'import { brandValue } from "#/utils/brand";',
      ],
      "src/parser/service/tailordb/types.ts": [
        'import type { TailorAnyDBType } from "#/configure/services/tailordb/index";',
        'import type { TailorAnyDBField } from "#/configure/services/tailordb/types";',
      ],
    };
    expect(
      restrictedImports(
        Object.fromEntries(
          Object.entries(sources).map(([file, lines]) => [
            file,
            [...lines, "export type Used = unknown;"].join("\n"),
          ]),
        ),
      ),
    ).toEqual(
      [
        "src/configure/services/auth/types.ts:1",
        "src/configure/services/auth/types.ts:4",
        "src/configure/services/auth/types.ts:5",
        "src/configure/services/auth/types.ts:6",
        "src/parser/service/tailordb/types.ts:1",
        "src/plugin/types.ts:1",
        "src/plugin/types.ts:3",
      ].toSorted(),
    );
  });

  test("every override file entry without a glob names an existing file", () => {
    const missing = config.overrides
      .flatMap((override) => [...override.files, ...(override.excludeFiles ?? [])])
      .filter((entry) => !/[*?[\]{}]/.test(entry))
      .filter((entry) => !existsSync(path.join(packageRoot, entry)));
    expect(missing).toEqual([]);
  });
});
