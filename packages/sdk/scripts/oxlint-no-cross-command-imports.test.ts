import { describe, expect, test } from "vitest";
import { lintWithLocalRule } from "./test-helpers/local-rule";

function flaggedLines(fileName: string, lines: string[], level: "error" | "off" = "error") {
  return lintWithLocalRule({
    rule: "no-cross-command-imports",
    level,
    fileName,
    source: [...lines, ""].join("\n"),
  })
    .filter(({ rule }) => rule === "local(no-cross-command-imports)")
    .map(({ line }) => line);
}

const intoDeploy = [
  'import { planAuth } from "#/cli/commands/deploy/auth";',
  'import type { PlanContext } from "#/cli/commands/deploy/types";',
  'import { resourceTrn } from "./deploy/label";',
  'export { planIdP } from "#/cli/commands/deploy/idp";',
  'export * from "#/cli/commands/deploy/executor";',
  'export const load = () => import("#/cli/commands/deploy/deploy");',
  'export type Context = import("#/cli/commands/deploy/types").PlanContext;',
  'import { deployCommand } from "#/cli/commands/deploy";',
  'import { showCommand } from "#/cli/commands/show";',
];

describe("local/no-cross-command-imports", () => {
  test("flags each import form that reaches into another command", () => {
    expect(flaggedLines("src/cli/commands/remove.ts", intoDeploy)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9,
    ]);
  });

  test("flags a relative import that leaves the command's directory for another command", () => {
    expect(
      flaggedLines("src/cli/commands/workflow/run.ts", [
        'import { argumentToSend } from "../function/run-function";',
      ]),
    ).toEqual([1]);
  });

  test("flags a module outside cli/commands that imports a command's module", () => {
    expect(
      flaggedLines("src/cli/shared/workflow-run.ts", [
        'import { resourceTrn } from "#/cli/commands/deploy/label";',
        'import { composeExecutionErrorString } from "../commands/function/logs";',
      ]),
    ).toEqual([1, 2]);
    expect(
      flaggedLines("src/cli/deploy/apply-phases.ts", [
        'import { deployCommand } from "#/cli/commands/deploy/index";',
      ]),
    ).toEqual([1]);
  });

  test("allows imports within one command, including its nested subcommands", () => {
    expect(
      flaggedLines("src/cli/commands/deploy/index.ts", [
        'import { deploy } from "./deploy";',
        'import { resourceTrn } from "#/cli/commands/deploy/label";',
        'import { planTailorDB } from "./tailordb/plan";',
      ]),
    ).toEqual([]);
    expect(
      flaggedLines("src/cli/commands/workspace/user/list.ts", [
        'import { workspaceInfo } from "../transform";',
        'import { listWorkspaces } from "#/cli/commands/workspace/list";',
      ]),
    ).toEqual([]);
  });

  test("allows imports of modules outside cli/commands and of packages", () => {
    expect(
      flaggedLines("src/cli/commands/remove.ts", [
        'import { planAuth } from "#/cli/deploy/auth";',
        'import { logger } from "#/cli/shared/logger";',
        'import { z } from "zod";',
      ]),
    ).toEqual([]);
  });

  test("skips an import() whose source is not a string literal", () => {
    expect(
      flaggedLines("src/cli/commands/remove.ts", [
        "export const load = (name: string) => import(name);",
        "export const loadDeploy = () => import(`#/cli/commands/deploy/${'deploy'}`);",
      ]),
    ).toEqual([]);
  });

  test("reports nothing when disabled", () => {
    expect(flaggedLines("src/cli/commands/remove.ts", intoDeploy, "off")).toEqual([]);
  });
});
