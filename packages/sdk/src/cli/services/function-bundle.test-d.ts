import { assertType, describe, test } from "vitest";
import type { BuildFunctionBundleOptions } from "./function-bundle";

describe("BuildFunctionBundleOptions", () => {
  const options = {
    kind: "executor",
    name: "fn",
    sourceFile: "fn.ts",
    tsconfig: undefined,
    entry: () => "",
  } as const;

  test("rejects omitting runtimeGlobals", () => {
    // @ts-expect-error every caller names the function for runtime-global errors
    assertType<BuildFunctionBundleOptions>(options);
  });
});
