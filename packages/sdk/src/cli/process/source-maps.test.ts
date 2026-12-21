import { describe, expect, test } from "vitest";
import { isSourceMapsOptedOut } from "./source-maps";

describe("isSourceMapsOptedOut", () => {
  test.each([
    ["--no-enable-source-maps in execArgv", { execArgv: ["--no-enable-source-maps"] }],
    ["underscore alias in execArgv", { execArgv: ["--no_enable_source_maps"] }],
    [
      "flag among other NODE_OPTIONS",
      { execArgv: [], nodeOptions: "--max-old-space-size=4096 --no-enable-source-maps" },
    ],
    ["underscore alias in NODE_OPTIONS", { execArgv: [], nodeOptions: "--no_enable_source_maps" }],
    [
      "double-quoted flag in NODE_OPTIONS",
      { execArgv: [], nodeOptions: '"--no-enable-source-maps"' },
    ],
  ])("is true for %s", (_name, input) => {
    expect(isSourceMapsOptedOut(input)).toBe(true);
  });

  test.each([
    ["no flags", { execArgv: [] }],
    ["empty NODE_OPTIONS", { execArgv: [], nodeOptions: "" }],
    ["--enable-source-maps", { execArgv: [], nodeOptions: "--enable-source-maps" }],
    [
      "unrelated flags",
      { execArgv: ["--trace-warnings"], nodeOptions: "--max-old-space-size=4096" },
    ],
  ])("is false for %s", (_name, input) => {
    expect(isSourceMapsOptedOut(input)).toBe(false);
  });
});
