import { describe, expect, test } from "vitest";
import { lintWithLocalRule } from "./test-helpers/local-rule";

const flagged = [
  "export const profile = process.env.TAILOR_PLATFORM_PROFILE;",
  'export const token = process.env["TAILOR_PLATFORM_TOKEN"];',
  "export const url = process?.env.TAILOR_PLATFORM_URL;",
  "export const dir = globalThis.process.env.TAILOR_BUILD_OUTPUT_DIR;",
  "export const dts = process.env[`TAILOR_DTS_PATH`];",
  'process.env.TAILOR_CONFIG_PATH = "tailor.config.ts";',
  "delete process.env.TAILOR_PLATFORM_WORKSPACE_ID;",
  "export const { TAILOR_PLATFORM_FOLDER_ID, HOME } = process.env;",
  'export const t2 = process["env"].TAILOR_PLATFORM_TOKEN;',
  'export const t3 = globalThis["process"].env.TAILOR_PLATFORM_TOKEN;',
  "export const t4 = (process.env as NodeJS.ProcessEnv).TAILOR_PLATFORM_TOKEN;",
  "export const t5 = process.env!.TAILOR_PLATFORM_TOKEN;",
  "export const t6 = (process.env satisfies NodeJS.ProcessEnv).TAILOR_PLATFORM_TOKEN;",
  "export const t7 = (process?.env)?.TAILOR_PLATFORM_TOKEN;",
  "export const { env: { TAILOR_PLATFORM_URL: u1 } } = process;",
  "export const { env: { TAILOR_PLATFORM_URL: u2 } = {} } = process;",
  "export let u3; ({ TAILOR_PLATFORM_URL: u3 } = process.env);",
  "export const u4 = ({ TAILOR_PLATFORM_URL: url } = process.env) => url;",
  "export const { [`TAILOR_DTS_PATH`]: d2 } = process.env;",
  'export const { "TAILOR_DTS_PATH": d3 } = process.env;',
];

const clean = [
  "export const home = process.env.HOME;",
  "export const bundled = process.env.__TAILOR_PLATFORM_BUNDLE;",
  "export const name = process.env[TAILOR_ENV_NAME];",
  "export const built = process.env[`TAILOR_${TAILOR_ENV_NAME}`];",
  "export const child = env.TAILOR_PLATFORM_TOKEN;",
  'export const text = "process.env.TAILOR_PLATFORM_TOKEN";',
  "export const c1 = other.process.env.TAILOR_PLATFORM_TOKEN;",
  "export const c2 = globalThis.other.env.TAILOR_PLATFORM_TOKEN;",
  "export const c3 = process.other.TAILOR_PLATFORM_TOKEN;",
  "export const all = process.env;",
  "export const { ...rest } = process.env;",
  "export const { TAILOR_PLATFORM_URL: c4 } = process;",
  "export const { env: { TAILOR_PLATFORM_URL: c5 } } = other;",
  "export const { other: { TAILOR_PLATFORM_URL: c6 } } = process;",
  "export const { env: { TAILOR_PLATFORM_URL: c7 } } = process.env;",
  "export const { HOME: { TAILOR_PLATFORM_URL: c8 } } = process.env;",
];

const fixture = [...flagged, ...clean, ""].join("\n");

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
      flagged.map((_, index) => ({ rule: "local(no-direct-tailor-env)", line: index + 1 })),
    );
  });

  test("reports nothing when disabled, so the fixture itself is clean", () => {
    expect(lint("off")).toEqual([]);
  });
});
