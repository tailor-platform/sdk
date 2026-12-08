import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import { expect } from "vitest";

const packageRoot = path.resolve(import.meta.dirname, "../..");
// Run the JS bin through node: spawnSync cannot start the node_modules/.bin shim on Windows.
const oxlintBin = path.join(packageRoot, "node_modules/oxlint/bin/oxlint");
const pluginPath = path.join(packageRoot, "oxlint-plugins/index.js");

// A JS plugin that throws is reported as a diagnostic with no code and no labels.
type Diagnostic = {
  code?: string;
  message: string;
  filename: string;
  labels: { span: { line: number } }[];
};

type LintWithLocalRuleParams = {
  /** Rule name without the `local/` prefix. */
  rule: string;
  level: "error" | "off";
  /** Rule options, passed after the level. */
  options?: unknown;
  /** Path of the linted file relative to a temporary directory; its extension decides how oxlint parses it. */
  fileName: string;
  source: string;
};

/**
 * Lint a source with one rule of the local oxlint plugin and no other rule.
 * @param params - The rule, its level, and the file to lint
 * @returns The rule and line of each diagnostic
 */
export function lintWithLocalRule(
  params: LintWithLocalRuleParams,
): { rule: string; line: number }[] {
  return lintMessagesWithLocalRule(params).map(({ rule, line }) => ({ rule, line }));
}

/**
 * Lint a source like {@link lintWithLocalRule}, keeping each diagnostic's message.
 * @param params - The rule, its level, and the file to lint
 * @returns The rule, line, and message of each diagnostic
 */
export function lintMessagesWithLocalRule(
  params: LintWithLocalRuleParams,
): { rule: string; line: number; message: string }[] {
  const diagnostics = lintDiagnosticsWithLocalRule(params);
  expect(
    diagnostics.filter(({ code }) => code === undefined).map(({ message }) => message),
  ).toEqual([]);
  return diagnostics.map((diagnostic) => ({
    rule: diagnostic.code ?? "",
    line: diagnostic.labels[0]?.span.line ?? 0,
    message: diagnostic.message,
  }));
}

/**
 * Lint a source like {@link lintWithLocalRule}, keeping the diagnostics of a rule that throws.
 * @param params - The rule, its level and options, the file to lint, and the name of the config file
 * @returns Every diagnostic oxlint reports
 */
export function lintDiagnosticsWithLocalRule(
  params: LintWithLocalRuleParams & { configFileName?: string },
): Diagnostic[] {
  const { rule, level, options, fileName, source, configFileName } = params;
  return lintFiles({
    config: {
      plugins: [],
      rules: { [`local/${rule}`]: options === undefined ? level : [level, options] },
    },
    files: { [fileName]: source },
    configFileName,
  });
}

type LintFilesParams = {
  /** oxlint config; the local plugin is added to its `jsPlugins`. */
  config: Record<string, unknown>;
  /** Source of each file, keyed by its path relative to a temporary directory. */
  files: Record<string, string>;
  /** Name of the config file written to that directory. */
  configFileName?: string;
};

/**
 * Lint files in a temporary directory with a config that loads the local oxlint plugin.
 * @param params - The config, the files, and the name of the config file
 * @returns Every diagnostic oxlint reports, with each file's path relative to the directory
 */
export function lintFiles(params: LintFilesParams): Diagnostic[] {
  const { config, files, configFileName = ".oxlintrc.json" } = params;
  using tmp = tempDir("oxlint-local-");
  writeFileSync(
    path.join(tmp.dir, configFileName),
    JSON.stringify({ ...config, jsPlugins: [pluginPath] }),
  );
  for (const [file, source] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(tmp.dir, file)), { recursive: true });
    writeFileSync(path.join(tmp.dir, file), source);
  }
  const result = spawnSync(
    process.execPath,
    [oxlintBin, "--config", configFileName, "-f", "json", ...Object.keys(files)],
    { cwd: tmp.dir, encoding: "utf8" },
  );
  expect(result.error).toBeUndefined();
  expect(result.stderr).toBe("");
  return (JSON.parse(result.stdout) as { diagnostics: Diagnostic[] }).diagnostics;
}
