import { describe, expect, test } from "vitest";
import { buildOptionsOf, bundleSettingsOf } from "./build-options";

describe("buildOptionsOf", () => {
  test("reads the options from buildOptions", () => {
    expect(
      buildOptionsOf({
        buildOptions: {
          inlineSourcemap: false,
          logLevel: "WARN",
          allowedRuntimeGlobals: { "@ai-sdk/gateway": ["Buffer"] },
        },
      }),
    ).toEqual({
      inlineSourcemap: false,
      logLevel: "WARN",
      allowedRuntimeGlobals: { "@ai-sdk/gateway": ["Buffer"] },
    });
  });

  test("reads treeshake from buildOptions", () => {
    expect(
      buildOptionsOf({ buildOptions: { treeshake: { propertyReadSideEffects: false } } }).treeshake,
    ).toEqual({ propertyReadSideEffects: false });
  });

  test("reads inlineSourcemapDependencySources from buildOptions", () => {
    expect(
      buildOptionsOf({ buildOptions: { inlineSourcemapDependencySources: true } })
        .inlineSourcemapDependencySources,
    ).toBe(true);
  });

  test("falls back to the deprecated top-level inlineSourcemap and logLevel", () => {
    // oxlint-disable-next-line typescript/no-deprecated -- The fallback for the deprecated fields is what this test covers.
    expect(buildOptionsOf({ inlineSourcemap: false, logLevel: "ERROR" })).toEqual({
      inlineSourcemap: false,
      logLevel: "ERROR",
      allowedRuntimeGlobals: undefined,
    });
  });

  test("leaves every option unset when neither place sets it", () => {
    expect(buildOptionsOf({})).toEqual({
      inlineSourcemap: undefined,
      inlineSourcemapDependencySources: undefined,
      logLevel: undefined,
      allowedRuntimeGlobals: undefined,
    });
  });
});

describe("bundleSettingsOf", () => {
  test("resolves every bundle setting the config sets", () => {
    expect(
      bundleSettingsOf({
        path: "/project/tailor.config.ts",
        buildOptions: {
          inlineSourcemap: false,
          inlineSourcemapDependencySources: ["some-lib"],
          inlineSourcemapProjectSources: { exclude: ["src/generated/**"] },
          logLevel: "warn",
          treeshake: { propertyReadSideEffects: false },
          allowedRuntimeGlobals: { "@ai-sdk/gateway": ["Buffer"] },
        },
        defaultDateRepresentation: "temporal",
        defaultDecimalRepresentation: "decimal",
      }),
    ).toStrictEqual({
      baseDir: "/project",
      inlineSourcemap: false,
      inlineSourcemapDependencySources: ["some-lib"],
      inlineSourcemapProjectSources: { exclude: ["src/generated/**"], root: "/project" },
      bundleLogLevel: "WARN",
      bundleTreeshake: { propertyReadSideEffects: false },
      allowedRuntimeGlobals: { "@ai-sdk/gateway": ["Buffer"] },
      dateDefault: "temporal",
      decimalDefault: "decimal",
    });
  });
});
