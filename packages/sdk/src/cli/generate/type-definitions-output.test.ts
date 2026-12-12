import * as path from "pathe";
import { describe, expect, test } from "vitest";
import { captureStderr } from "#/cli/test-helpers/capture-output";
import { printTypeDefinitions } from "./type-definitions-output";

describe("printTypeDefinitions", () => {
  test("prints the written file relative to the working directory", () => {
    using stderr = captureStderr();

    printTypeDefinitions({ written: true, path: path.join(process.cwd(), "tailor.d.ts") });

    expect(stderr.output).toBe("\nGenerated type definitions: tailor.d.ts\n");
  });

  test("prints a failure as two error lines", () => {
    using stderr = captureStderr();

    printTypeDefinitions({
      written: false,
      reason: "failed",
      error: { code: "UNEXPECTED_ERROR", message: "EISDIR: illegal operation on a directory" },
    });

    expect(stderr.output).toBe(
      "✖ Error generating types\n✖ EISDIR: illegal operation on a directory\n",
    );
  });

  test("prints nothing when the content mapper reads the definitions", () => {
    using stderr = captureStderr();

    printTypeDefinitions({ written: false, reason: "contentMapper" });
    printTypeDefinitions(undefined);

    expect(stderr.output).toBe("");
  });
});
