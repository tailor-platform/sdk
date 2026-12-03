import { describe, expect, test } from "vitest";
import { projectDirectory } from "./project-directory";

describe("projectDirectory", () => {
  test("is the directory of the config file the CLI passes, so a subdirectory shares its project's selection", () => {
    expect(
      projectDirectory({ TAILOR_CONFIG_PATH: "/work/app/tailor.config.ts" }, "/work/app/src/deep"),
    ).toBe("/work/app");
  });

  test("resolves a relative config path against the working directory, so the project directory is absolute", () => {
    expect(projectDirectory({ TAILOR_CONFIG_PATH: "./tailor.config.ts" }, "/work/app")).toBe(
      "/work/app",
    );
    expect(projectDirectory({ TAILOR_CONFIG_PATH: "../app/tailor.config.ts" }, "/work/other")).toBe(
      "/work/app",
    );
  });

  test("falls back to the working directory when the CLI passed no config file", () => {
    expect(projectDirectory({}, "/work/app")).toBe("/work/app");
  });

  test("treats an empty config path as none", () => {
    expect(projectDirectory({ TAILOR_CONFIG_PATH: "" }, "/work/app")).toBe("/work/app");
  });
});
