import { describe, expect, test } from "vitest";
import { lintWithLocalRule } from "./test-helpers/local-rule";

const fixture = [
  "export const profile = process.env.TAILOR_PLATFORM_PROFILE;",
  'export const token = process.env["TAILOR_PLATFORM_TOKEN"];',
  "export const url = process?.env.TAILOR_PLATFORM_URL;",
  "export const dir = globalThis.process.env.TAILOR_BUILD_OUTPUT_DIR;",
  "export const dts = process.env[`TAILOR_DTS_PATH`];",
  'process.env.TAILOR_CONFIG_PATH = "tailor.config.ts";',
  "delete process.env.TAILOR_PLATFORM_WORKSPACE_ID;",
  "export const { TAILOR_PLATFORM_FOLDER_ID, HOME } = process.env;",
  "export const home = process.env.HOME;",
  "export const bundled = process.env.__TAILOR_PLATFORM_BUNDLE;",
  "export const name = process.env[TAILOR_ENV_NAME];",
  "export const child = env.TAILOR_PLATFORM_TOKEN;",
  'export const text = "process.env.TAILOR_PLATFORM_TOKEN";',
  "",
].join("\n");

function lint(level: "error" | "off") {
  return lintWithLocalRule({
    rule: "no-direct-tailor-env",
    level,
    fileName: "src/cli/commands/command.ts",
    source: fixture,
  });
}

describe("local/no-direct-tailor-env", () => {
  test("flags each read, write, delete, and destructuring of a TAILOR_* variable on process.env", () => {
    expect(lint("error")).toEqual(
      [1, 2, 3, 4, 5, 6, 7, 8].map((line) => ({ rule: "local(no-direct-tailor-env)", line })),
    );
  });

  test("reports nothing when disabled, so the fixture itself is clean", () => {
    expect(lint("off")).toEqual([]);
  });
});
