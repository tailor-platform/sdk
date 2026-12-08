import { describe, expect, test } from "vitest";
import { fakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { cliDeps } from "./deps";

describe("cliDeps", () => {
  test("returns the deps the command was run with", () => {
    const deps = fakeCliDeps({ workspaceId: "workspace-1" });

    expect(cliDeps({ $deps: deps })).toBe(deps);
  });

  test("fails when the command was run without deps", () => {
    expect(() => cliDeps({})).toThrow(
      "The command was run without CLI deps; pass `deps` to runMain or runCommand.",
    );
  });
});
