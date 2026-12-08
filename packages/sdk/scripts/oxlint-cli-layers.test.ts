import { describe, expect, test } from "vitest";
import { lintMessagesWithLocalRule, lintWithLocalRule } from "./test-helpers/local-rule";

function flaggedLines(fileName: string, lines: string[], level: "error" | "off" = "error") {
  return lintWithLocalRule({
    rule: "cli-layers",
    level,
    fileName,
    source: [...lines, ""].join("\n"),
  })
    .filter(({ rule }) => rule === "local(cli-layers)")
    .map(({ line }) => line);
}

const intoConfig = [
  'import { loadConfig } from "#/cli/config/config-loader";',
  'import type { LoadedConfig } from "#/cli/config/config-loader";',
  'export { loadConfig } from "#/cli/config/config-loader";',
  'export * from "#/cli/config/config-loader";',
  'export const load = () => import("#/cli/config/config-loader");',
  'export type Loaded = import("#/cli/config/config-loader").LoadedConfig;',
];

describe("local/cli-layers", () => {
  test("flags each import form from the foundation layer into the project layer", () => {
    expect(flaggedLines("src/cli/platform/client.ts", intoConfig)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  test("flags imports into a higher layer, relative or aliased", () => {
    expect(
      flaggedLines("src/cli/ui/spinner.ts", ['import { resourceTrn } from "../deploy/label";']),
    ).toEqual([1]);
    expect(
      flaggedLines("src/cli/services/application.ts", [
        'import { generateUserTypes } from "#/cli/generate/type-generator";',
      ]),
    ).toEqual([1]);
    expect(
      flaggedLines("src/cli/deploy/deploy.ts", ['import { apply } from "#/cli/lib";']),
    ).toEqual([1]);
  });

  test("names both layers in the message", () => {
    const messages = (fileName: string, line: string) =>
      lintMessagesWithLocalRule({
        rule: "cli-layers",
        level: "error",
        fileName,
        source: `${line}\n`,
      })
        .filter(({ rule }) => rule === "local(cli-layers)")
        .map(({ message }) => message);
    expect(
      messages(
        "src/cli/platform/client.ts",
        'import { loadConfig } from "#/cli/config/config-loader";',
      ),
    ).toEqual([
      "cli/platform is in the foundation layer and must not import cli/config from the higher project layer. Move the code both need into a layer both may import.",
    ]);
    expect(
      messages("src/cli/commands/remove.ts", 'import { mainCommand } from "../main";'),
    ).toEqual([
      "cli/commands is in the command layer and must not import cli/main from the higher entry point layer. Move the code both need into a layer both may import.",
    ]);
  });

  test("flags a relative import that leaves a nested directory for a higher layer", () => {
    expect(
      flaggedLines("src/cli/services/workflow/start-context.ts", [
        'import { resourceTrn } from "../../deploy/label";',
      ]),
    ).toEqual([1]);
  });

  test("places a directory's index import in that directory's layer", () => {
    expect(flaggedLines("src/cli/ui/spinner.ts", ['import { deploy } from "../deploy";'])).toEqual([
      1,
    ]);
    expect(
      flaggedLines("src/cli/workflow/run.ts", ['import { deploy } from "#/cli/deploy";']),
    ).toEqual([]);
    expect(
      flaggedLines("src/cli/platform/client.ts", [
        'export const load = () => import("#/cli/crashreport");',
      ]),
    ).toEqual([]);
  });

  test("puts only main and lib among the entry points, and ts-hook in the foundation", () => {
    expect(
      flaggedLines("src/cli/content-mapper/loaded-files.ts", [
        'import { resolveSync } from "../ts-hook.mjs";',
      ]),
    ).toEqual([]);
    expect(
      flaggedLines("src/cli/process/register-ts-hook.ts", [
        'import { resolveSync } from "../ts-hook.mjs";',
      ]),
    ).toEqual([]);
  });

  test("treats a directory the layers do not list as a feature", () => {
    expect(
      flaggedLines("src/cli/platform/client.ts", [
        'import { probe } from "#/cli/newfeature/probe";',
      ]),
    ).toEqual([1]);
    expect(
      flaggedLines("src/cli/newfeature/probe.ts", [
        'import { resourceTrn } from "#/cli/deploy/label";',
      ]),
    ).toEqual([]);
  });

  test("allows imports within a layer and into lower layers", () => {
    expect(
      flaggedLines("src/cli/platform/client.ts", ['import { logger } from "#/cli/ui/logger";']),
    ).toEqual([]);
    expect(
      flaggedLines("src/cli/services/application.ts", [
        'import { getDistDir } from "#/cli/bundler/dist-dir";',
      ]),
    ).toEqual([]);
    expect(
      flaggedLines("src/cli/deploy/deploy.ts", [
        'import { migrate } from "#/cli/tailordb/migrate/snapshot";',
        'import { loadApplication } from "#/cli/services/application";',
        'import { logger } from "../ui/logger";',
      ]),
    ).toEqual([]);
    expect(
      flaggedLines("src/cli/commands/remove.ts", [
        'import { initOperatorClient } from "#/cli/platform/client";',
        'import { resourceTrn } from "#/cli/deploy/label";',
      ]),
    ).toEqual([]);
    expect(
      flaggedLines("src/cli/lib.ts", ['export { deploy } from "#/cli/deploy/deploy";']),
    ).toEqual([]);
    expect(flaggedLines("src/cli/main.ts", ['import { apply } from "./lib";'])).toEqual([]);
  });

  test("leaves imports into cli/commands to local/no-cross-command-imports", () => {
    expect(
      flaggedLines("src/cli/platform/client.ts", [
        'import { deployCommand } from "#/cli/commands/deploy";',
      ]),
    ).toEqual([]);
  });

  test("checks only imports between modules under src/cli", () => {
    expect(
      flaggedLines("src/plugin/manager.ts", ['import { resourceTrn } from "#/cli/deploy/label";']),
    ).toEqual([]);
    expect(
      flaggedLines("src/cli/platform/client.ts", [
        'import { assertDefined } from "#/utils/assert";',
        'import { z } from "zod";',
      ]),
    ).toEqual([]);
  });

  test("skips an import() whose source is not a string literal", () => {
    expect(
      flaggedLines("src/cli/platform/client.ts", [
        "export const load = (name: string) => import(name);",
      ]),
    ).toEqual([]);
  });

  test("reports nothing when disabled", () => {
    expect(flaggedLines("src/cli/platform/client.ts", intoConfig, "off")).toEqual([]);
  });
});
