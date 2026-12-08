import { runCommand } from "@politty/zod";
import open from "open";
import { aroundEach, describe, expect, test, vi } from "vitest";
import { loadConsoleBaseUrl } from "#/cli/platform/context";
import { captureStdout } from "#/cli/test-helpers/capture-output";
import { fakeCliDeps, type FakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { openAuthConnectionCommand } from "./open";
import type { ChildProcess } from "node:child_process";

vi.mock("open", () => ({
  default: vi.fn(),
}));

vi.mock("#/cli/platform/context", () => ({
  loadConsoleBaseUrl: vi.fn(),
}));

describe("authconnection open --json", () => {
  let deps: FakeCliDeps;

  aroundEach(async (runTest) => {
    deps = fakeCliDeps({ workspaceId: "12345678-1234-4abc-8def-123456789012" });
    vi.mocked(loadConsoleBaseUrl).mockResolvedValue("https://console.tailor.tech");
    vi.mocked(open).mockResolvedValue({} as ChildProcess);

    await runTest();
  });

  test.each([
    ["the browser opens", () => vi.mocked(open).mockResolvedValue({} as ChildProcess), true],
    [
      "opening the browser fails",
      () => vi.mocked(open).mockRejectedValue(new Error("browser unavailable")),
      false,
    ],
  ])("emits a parseable JSON object when %s", async (_desc, setupMock, opened) => {
    setupMock();

    using stdout = captureStdout();
    using _stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    using _json = jsonMode();

    await runCommand(openAuthConnectionCommand, [], { deps });

    expect(JSON.parse(stdout.output)).toEqual({
      consoleUrl:
        "https://console.tailor.tech/workspaces/12345678-1234-4abc-8def-123456789012/services/auth-connections",
      workspaceId: "12345678-1234-4abc-8def-123456789012",
      opened,
    });
  });

  test("allows a missing profile when the workspace ID is overridden", async () => {
    using _stdout = captureStdout();
    using _stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    await runCommand(
      openAuthConnectionCommand,
      ["--profile", "missing", "--workspace-id", "12345678-1234-4abc-8def-123456789012"],
      { deps },
    );

    expect(loadConsoleBaseUrl).toHaveBeenCalledWith({
      profile: "missing",
      allowMissingProfile: true,
    });
  });
});
