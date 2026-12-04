import { describe, expect, test } from "vitest";
import { exportFailureMessage } from "./export-failure";

describe("exportFailureMessage", () => {
  test("reads the message, details and suggestion of the JSON error envelope on the last line", () => {
    const stderr = [
      'Bundling 1 files for "api"',
      JSON.stringify({
        error: {
          code: "UNEXPECTED_ERROR",
          message: "Build failed with 1 error:\nresolvers/broken.ts:7:33",
          details: "db.main is missing",
          suggestion: "Fix the import",
        },
      }),
    ].join("\n");

    expect(exportFailureMessage(stderr)).toBe(
      "Build failed with 1 error:\nresolvers/broken.ts:7:33\ndb.main is missing\nFix the import",
    );
  });

  test("falls back to the whole output when the last line is not an error envelope", () => {
    expect(exportFailureMessage("node: bad option\n")).toBe("node: bad option");
  });

  test("returns undefined for empty output", () => {
    expect(exportFailureMessage("\n")).toBeUndefined();
  });
});
