import { describe, expect, test } from "vitest";
import { lintWithLocalRule } from "./test-helpers/local-rule";

const fixture = [
  'vi.mock("#/cli/platform/client");',
  'vi.mock("#/cli/platform/context", () => ({}));',
  'vi.doMock("#/cli/platform/operator-context");',
  'vi.mock("#/cli/platform/deps.ts");',
  'vi.mock("#/cli/args/readonly-guard");',
  'vi.mock("../platform/client");',
  'vi.mock(import("../args/readonly-guard"));',
  'vi.mock("#/cli/platform/token-store");',
  'vi.mock("./client");',
  'vi.mock("#/cli/platform/client-extra");',
  "vi.mocked(initOperatorClient);",
  "",
].join("\n");

function lint(level: "error" | "off") {
  return lintWithLocalRule({
    rule: "no-platform-module-mock",
    level,
    fileName: "src/cli/commands/command.test.ts",
    source: fixture,
  });
}

describe("local/no-platform-module-mock", () => {
  test("flags a mock of each Platform access module, by #/ or relative path", () => {
    expect(lint("error")).toEqual(
      [1, 2, 3, 4, 5, 6, 7].map((line) => ({ rule: "local(no-platform-module-mock)", line })),
    );
  });

  test("reports nothing when disabled, so the fixture itself is clean", () => {
    expect(lint("off")).toEqual([]);
  });
});
