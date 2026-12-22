import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { API } from "typescript/sync";
import { describe, expect, test } from "vitest";
import { lintFiles } from "./test-helpers/local-rule";

const packageRoot = path.resolve(import.meta.dirname, "..");

type Override = { files: string[]; excludeFiles?: string[]; rules?: Record<string, unknown> };
type ImportEntry = { to?: string[]; packages?: string[] };
type Declaration = {
  aliases: Record<string, string>;
  files: string[];
  ignore?: string[];
  zones: { files: string[]; excludeFiles?: string[]; imports: ImportEntry[] }[];
  layers: { root: string; excludeFiles?: string[]; order: { entries: string[] | "*" }[] };
  private: { path: string; allowFrom?: string[]; excludeFiles?: string[] }[];
};
const config = JSON.parse(readFileSync(path.join(packageRoot, ".oxlintrc.json"), "utf8")) as {
  rules: Record<string, unknown>;
  overrides: Override[];
};
const boundaries = config.rules["local/import-boundaries"];

/**
 * Lint files with the package's `local/import-boundaries` declaration and the
 * `no-restricted-imports` settings of its `.oxlintrc.json` overrides, and no other rule.
 * @param files - Source of each file, keyed by its path relative to the package
 * @returns Each `file:line rule` with a diagnostic of either rule
 */
function lintImports(files: Record<string, string>): string[] {
  const overrides = config.overrides
    .filter((override) => override.rules?.["no-restricted-imports"] !== undefined)
    .map(({ files: globs, excludeFiles, rules }) => ({
      files: globs,
      ...(excludeFiles && { excludeFiles }),
      rules: { "no-restricted-imports": rules?.["no-restricted-imports"] },
    }));
  const diagnostics = lintFiles({
    config: {
      plugins: [],
      categories: { correctness: "off" },
      rules: boundaries === undefined ? {} : { "local/import-boundaries": boundaries },
      overrides,
    },
    files: Object.fromEntries(Object.entries(files).map(([file, source]) => [file, `${source}\n`])),
  });
  expect(
    diagnostics.filter(({ code }) => code === undefined).map(({ message }) => message),
  ).toEqual([]);
  const short: Record<string, string> = {
    "local(import-boundaries)": "boundaries",
    "eslint(no-restricted-imports)": "restricted",
  };
  const lines = diagnostics
    .filter(({ code }) => code !== undefined && code in short)
    .map(
      ({ code, filename, labels }) => `${filename}:${labels[0]?.span.line} ${short[code ?? ""]}`,
    );
  return [...new Set(lines)].toSorted();
}

const flagged = (file: string, lines: number[], rule = "boundaries") =>
  lines.map((line) => `${file}:${line} ${rule}`);

/**
 * Lint one file per entry, each importing one specifier on its first line.
 * @param cases - Importer path and the import statement it holds
 * @returns The importers with a diagnostic
 */
function flaggedImporters(cases: [file: string, line: string][]): string[] {
  const found = lintImports(Object.fromEntries(cases));
  return cases.map(([file]) => file).filter((file) => found.some((d) => d.startsWith(`${file}:`)));
}

describe(".oxlintrc.json import boundaries", () => {
  test("the plugin manager keeps the plugin module restrictions; its exceptions are line-scoped", () => {
    const manager = "src/plugin/manager.ts";
    expect(
      lintImports({
        [manager]: [
          'import { db } from "#/configure/services/tailordb/index";',
          'import type { TailorTypePermission } from "#/configure/services/tailordb/permission";',
          'import type { TailorAnyDBField } from "#/configure/services/tailordb/types";',
          'import { t } from "#/configure/types/type";',
          'import { db as schemaDb } from "#/configure/services/tailordb/schema";',
          'import { logger } from "#/cli/ui/logger";',
          'import { kyselyTypePlugin } from "#/plugin/builtin/kysely-type";',
          'import { fieldValue } from "#/configure/services/tailordb/types";',
        ].join("\n"),
      }),
    ).toEqual(flagged(manager, [1, 2, 4, 5, 6, 7, 8]));
  });

  test("built-in plugins may import configure but not cli", () => {
    const plugin = "src/plugin/builtin/seed/index.ts";
    expect(
      lintImports({
        [plugin]: [
          'import { db } from "#/configure/services/tailordb/schema";',
          'import { logger } from "#/cli/ui/logger";',
        ].join("\n"),
      }),
    ).toEqual(flagged(plugin, [2]));
  });

  test("the logger keeps the cli module restrictions; its exceptions are line-scoped", () => {
    const logger = "src/cli/ui/logger.ts";
    expect(
      lintImports({
        [logger]: [
          'import { stripVTControlCharacters } from "node:util";',
          'import { db } from "#/configure/services/tailordb/schema";',
          'import path from "node:path";',
        ].join("\n"),
      }),
    ).toEqual([
      ...flagged(logger, [1], "restricted"),
      ...flagged(logger, [2]),
      ...flagged(logger, [3], "restricted"),
    ]);
  });

  test("pure type modules may not import cli, even type-only", () => {
    const files = [
      "src/plugin/types.ts",
      "src/configure/services/auth/types.ts",
      "src/configure/services/auth/user.types.ts",
      "src/parser/service/tailordb/types.ts",
      "src/runtime/types.ts",
    ];
    expect(
      flaggedImporters(
        files.map((file) => [file, 'import type { OperatorClient } from "#/cli/platform/client";']),
      ),
    ).toEqual(files);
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
      lintImports(
        Object.fromEntries(
          Object.entries(sources).map(([file, lines]) => [file, lines.join("\n")]),
        ),
      ),
    ).toEqual(
      [
        ...flagged("src/configure/services/auth/types.ts", [1, 4, 5, 6]),
        ...flagged("src/parser/service/tailordb/types.ts", [1]),
        ...flagged("src/plugin/types.ts", [1, 3]),
      ].toSorted(),
    );
  });

  test("a module may import another layer's pure type module only as a type", () => {
    const sources = {
      "src/parser/service/x.ts": "#/configure/services/tailordb/types",
      "src/plugin/x.ts": "#/configure/services/tailordb/types",
      "src/cli/deploy/x.ts": "#/configure/services/tailordb/types",
      "src/configure/services/x.ts": "#/parser/service/auth/types",
      "src/configure/services/y.ts": "#/plugin/types",
      "src/parser/service/y.ts": "#/configure/services/auth/user.types",
      "src/plugin/y.ts": "#/configure/services/auth/user.types",
      "src/cli/deploy/y.ts": "#/configure/services/auth/user.types",
      "src/configure/services/auth/types.ts": "#/parser/service/auth/types",
    };
    expect(
      lintImports(
        Object.fromEntries(
          Object.entries(sources).map(([file, spec]) => [
            file,
            `import type { T } from "${spec}";\nimport { v } from "${spec}";`,
          ]),
        ),
      ),
    ).toEqual(
      Object.keys(sources)
        .flatMap((file) => flagged(file, [2]))
        .toSorted(),
    );
  });

  test("configure imports only the listed utils modules", () => {
    const file = "src/configure/services/x.ts";
    expect(
      lintImports({
        [file]: [
          'import { brand } from "#/utils/brand";',
          'import { PluginValidationError } from "#/utils/plugin-validation-error";',
          'import { registry } from "#/utils/wait-point-registry";',
          'import { grammar } from "#/utils/wait-point-key-grammar";',
          'import { helper } from "#/utils/test/helper";',
          'import { assert } from "#/utils/assert";',
        ].join("\n"),
      }),
    ).toEqual(flagged(file, [6]));
  });

  test("configure imports zod only as a type, and pure type modules not at all", () => {
    expect(
      lintImports({
        "src/configure/services/x.ts":
          'import type { ZodType } from "zod";\nimport { z } from "zod";',
        "src/parser/service/x.ts": 'import { z } from "zod";',
        "src/parser/service/auth/types.ts": 'import type { ZodType } from "zod";',
        "src/configure/services/auth/user.types.ts": 'import type { ZodType } from "zod";',
      }),
    ).toEqual([
      ...flagged("src/configure/services/auth/user.types.ts", [1]),
      ...flagged("src/configure/services/x.ts", [2]),
      ...flagged("src/parser/service/auth/types.ts", [1]),
    ]);
  });

  test("pure type modules import only types, and configure's not even types from utils", () => {
    const pure = "src/configure/services/auth/types.ts";
    expect(
      lintImports({
        [pure]: [
          'import type { T } from "#/configure/services/auth/other";',
          'import { v } from "#/configure/services/auth/other";',
          'import type { Kysely } from "kysely";',
          'import { sql } from "kysely";',
          'import type { Brand } from "#/utils/brand";',
        ].join("\n"),
        "src/configure/services/auth/user.types.ts": 'import type { Brand } from "#/utils/brand";',
        "src/parser/service/auth/types.ts": 'import type { Brand } from "#/utils/brand";',
      }),
    ).toEqual([
      ...flagged(pure, [2, 4, 5]),
      ...flagged("src/configure/services/auth/user.types.ts", [1]),
    ]);
  });

  test("pure type modules may not import schema modules, even type-only", () => {
    expect(
      flaggedImporters([
        ["src/configure/services/auth/types.ts", 'import type { S } from "./schema";'],
        [
          "src/parser/service/auth/types.ts",
          'import type { S } from "#/parser/service/auth/schema";',
        ],
        ["src/plugin/types.ts", 'import type { S } from "#/parser/service/auth/schema";'],
      ]),
    ).toEqual([
      "src/configure/services/auth/types.ts",
      "src/parser/service/auth/types.ts",
      "src/plugin/types.ts",
    ]);
  });

  test("parser modules may not import cli", () => {
    expect(
      flaggedImporters([["src/parser/service/x.ts", 'import { logger } from "#/cli/ui/logger";']]),
    ).toEqual(["src/parser/service/x.ts"]);
  });

  test("types and vitest modules may not import the modules above them", () => {
    expect(
      lintImports({
        "src/types/x.ts": [
          'import type { A } from "#/configure/services/auth/index";',
          'import type { B } from "#/cli/platform/client";',
          'import type { C } from "#/parser/service/auth/index";',
          'import type { D } from "#/plugin/manager";',
          'import type { E } from "#/utils/brand";',
        ].join("\n"),
        "src/vitest/x.ts":
          'import { logger } from "#/cli/ui/logger";\nimport { db } from "#/configure/index";',
      }),
    ).toEqual([...flagged("src/types/x.ts", [1, 2, 3, 4]), ...flagged("src/vitest/x.ts", [1])]);
  });

  test("a CLI module may not import a higher CLI layer", () => {
    expect(
      flaggedImporters([
        ["src/cli/platform/x.ts", 'import { load } from "#/cli/config/config-loader";'],
        ["src/cli/deploy/x.ts", 'import { apply } from "#/cli/lib";'],
        ["src/cli/commands/remove.ts", 'import { mainCommand } from "#/cli/main";'],
        ["src/cli/deploy/y.ts", 'import { loadApplication } from "#/cli/services/application";'],
        ["src/cli/commands/show.ts", 'import { label } from "#/cli/deploy/label";'],
        ["src/cli/main.ts", 'import { apply } from "./lib";'],
        ["src/cli/process/x.ts", 'import { resolveSync } from "../ts-hook.mjs";'],
      ]),
    ).toEqual(["src/cli/platform/x.ts", "src/cli/deploy/x.ts", "src/cli/commands/remove.ts"]);
  });

  test("each CLI folder sits in its layer", () => {
    const foundation = ["args", "crashreport", "errors", "platform", "process", "telemetry", "ui"];
    const project = ["bundler", "cache", "config", "services"];
    const cases: [string, string][] = [
      ...foundation.map((folder): [string, string] => [
        `src/cli/${folder}/x.ts`,
        'import { load } from "#/cli/services/application";',
      ]),
      ["src/cli/ts-hook.mjs", 'import { load } from "./services/application";'],
      ...project.map((folder): [string, string] => [
        `src/cli/${folder}/x.ts`,
        'import { label } from "#/cli/deploy/label";',
      ]),
    ];
    expect(flaggedImporters(cases)).toEqual(cases.map(([file]) => file));
  });

  test("only a command and the entry points may import that command's modules", () => {
    const intoDeploy = 'import { deployCommand } from "#/cli/commands/deploy";';
    expect(
      flaggedImporters([
        ["src/cli/commands/remove.ts", 'import { plan } from "#/cli/commands/deploy/plan";'],
        ["src/cli/deploy/x.ts", intoDeploy],
        ["src/cli/ui/x.ts", intoDeploy],
        ["src/cli/commands/deploy/x.ts", 'import { plan } from "#/cli/commands/deploy/plan";'],
        ["src/cli/main.ts", intoDeploy],
        ["src/cli/lib.ts", intoDeploy],
      ]),
    ).toEqual(["src/cli/commands/remove.ts", "src/cli/deploy/x.ts", "src/cli/ui/x.ts"]);
  });

  test("tests, test helpers, and fixtures are exempt from the CLI layers and commands", () => {
    const imports =
      'import { deployCommand } from "#/cli/commands/deploy";\nimport { apply } from "#/cli/lib";';
    expect(
      flaggedImporters([
        ["src/cli/deploy/x.test.ts", imports],
        ["src/cli/deploy/x.test-d.ts", imports],
        ["src/cli/services/resolver/test-helpers/x.ts", imports],
        ["src/cli/deploy/__test_fixtures__/x.ts", imports],
        [
          "e2e/x.test.ts",
          'import { m } from "../src/cli/commands/tailordb/migrate/test-helpers/m";',
        ],
        [
          "e2e/helper.ts",
          'import { m } from "../src/cli/commands/tailordb/migrate/test-helpers/m";',
        ],
      ]),
    ).toEqual([]);
  });

  test("tests and fixtures are exempt from the module boundaries; type tests and test helpers are not", () => {
    const intoCli = 'import { logger } from "#/cli/ui/logger";';
    expect(
      flaggedImporters([
        ["src/configure/x.test.ts", intoCli],
        ["src/configure/x.test-d.ts", intoCli],
        ["src/configure/test-helpers/x.ts", intoCli],
        ["src/plugin/test-helpers/x.ts", intoCli],
        ["src/cli/x/__test_fixtures__/tailor.config.ts", 'import { db } from "#/configure/index";'],
        [
          "src/cli/x/__test_fixtures__/resolvers/x.ts",
          'import { createResolver } from "@tailor-platform/sdk";',
        ],
      ]),
    ).toEqual([
      "src/configure/x.test-d.ts",
      "src/configure/test-helpers/x.ts",
      "src/plugin/test-helpers/x.ts",
    ]);
  });

  test("an import of the package's own name gets the verdict of the module it maps to", () => {
    expect(
      flaggedImporters([
        ["src/plugin/x.ts", 'import { db } from "@tailor-platform/sdk";'],
        ["src/parser/service/x.ts", 'import { db } from "@tailor-platform/sdk";'],
        [
          "src/cli/workflow/x.ts",
          'import type { MachineUserInvoker } from "@tailor-platform/sdk";',
        ],
        ["src/configure/x.ts", 'import { definePlugins } from "@tailor-platform/sdk/plugin";'],
        ["src/plugin/y.ts", 'import { Kysely } from "@tailor-platform/sdk/kysely";'],
      ]),
    ).toEqual([
      "src/plugin/x.ts",
      "src/parser/service/x.ts",
      "src/cli/workflow/x.ts",
      "src/configure/x.ts",
    ]);
  });

  test("the declaration's aliases map each tsconfig path to its module", () => {
    using api = new API();
    const tsconfig = api.readConfigFile(path.join(packageRoot, "tsconfig.json"));
    expect(tsconfig.error).toBeUndefined();
    const { compilerOptions } = tsconfig.config as {
      compilerOptions: { paths: Record<string, string[]> };
    };
    const { aliases } = (boundaries as [string, Declaration])[1];
    const prefix = (glob: string) => glob.replace(/\/\*$/, "/");
    const paths = Object.entries(compilerOptions.paths).map(([key, [target]]) => [
      prefix(key),
      prefix(path.posix.normalize(target ?? "")).replace(/\.ts$/, ""),
    ]);
    expect(aliases).toMatchObject(Object.fromEntries(paths));
  });

  test("the declaration is set only at the top level, where no override replaces it", () => {
    expect(boundaries).toBeDefined();
    expect(
      config.overrides.filter(
        (override) => override.rules?.["local/import-boundaries"] !== undefined,
      ),
    ).toEqual([]);
  });

  test("every glob of the declaration matches a module of the package", () => {
    const declaration = (boundaries as [string, Declaration])[1];
    const files = spawnSync("git", ["ls-files", "src", "e2e", "scripts"], {
      cwd: packageRoot,
      encoding: "utf8",
    })
      .stdout.split("\n")
      .filter(Boolean);
    const modules = files.flatMap((file) => {
      const stripped = file.replace(/(\.d)?\.[cm]?[jt]sx?$/, "");
      return stripped.endsWith("/index") ? [stripped, path.posix.dirname(stripped)] : [stripped];
    });
    const unmatched = (globs: string[], paths: string[]) =>
      globs.filter((glob) => !paths.some((p) => path.matchesGlob(p, glob)));
    const importerGlobs = [
      ...declaration.files,
      ...(declaration.ignore ?? []),
      ...declaration.zones.flatMap((zone) => [...zone.files, ...(zone.excludeFiles ?? [])]),
      ...(declaration.layers.excludeFiles ?? []),
      ...declaration.private.flatMap((p) => [...(p.allowFrom ?? []), ...(p.excludeFiles ?? [])]),
    ];
    const targetGlobs = [
      ...declaration.zones.flatMap((zone) => zone.imports.flatMap((entry) => entry.to ?? [])),
      ...declaration.private.map((p) => p.path),
      ...declaration.layers.order.flatMap(({ entries }) =>
        entries === "*" ? [] : entries.map((entry) => `${declaration.layers.root}/${entry}{,/**}`),
      ),
    ];
    expect(unmatched(importerGlobs, files)).toEqual([]);
    expect(unmatched(targetGlobs, modules)).toEqual([]);
  });

  test("cli modules may not import the Operator client factory that commands take from deps, except type-only", () => {
    const command = "src/cli/commands/example.ts";
    expect(
      lintImports({
        [command]: [
          'import { loadAccessToken } from "#/cli/platform/context";',
          'import { loadWorkspaceId } from "#/cli/platform/context";',
          'import { initOperatorClient } from "#/cli/platform/client";',
          'import type { loadAccessToken as LoadAccessToken } from "#/cli/platform/context";',
          'import { loadAccessToken as relativeLoad } from "../platform/context";',
          'import { initOperatorClient as relativeInit } from "../../platform/client";',
          'import { type OperatorClient, fetchAll } from "../platform/client";',
          "export const used = [loadAccessToken, loadWorkspaceId, initOperatorClient];",
          "export const relative = [relativeLoad, relativeInit, fetchAll];",
          "export type Used = typeof LoadAccessToken | OperatorClient;",
        ].join("\n"),
        "src/cli/platform/example.ts": [
          'import { loadAccessToken } from "./context";',
          "export const used = loadAccessToken;",
        ].join("\n"),
      }),
    ).toEqual(flagged(command, [3, 6], "restricted"));
  });

  test("every override file entry without a glob names an existing file", () => {
    const missing = config.overrides
      .flatMap((override) => [...override.files, ...(override.excludeFiles ?? [])])
      .filter((entry) => !/[*?[\]{}]/.test(entry))
      .filter((entry) => !existsSync(path.join(packageRoot, entry)));
    expect(missing).toEqual([]);
  });
});
