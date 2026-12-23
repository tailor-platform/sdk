import { runCommand } from "@politty/zod";
import open from "open";
import { aroundEach, describe, expect, test, vi } from "vitest";
import { captureStdout } from "#/cli/test-helpers/capture-output";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { platformLoginForTest } from "#/cli/test-helpers/platform-login";
import { openAuthConnectionCommand } from "./open";
import type { ChildProcess } from "node:child_process";

vi.mock("open", () => ({
  default: vi.fn(),
}));

describe("authconnection open --json", () => {
  aroundEach(async (runTest) => {
    platformLoginForTest({ workspaceId: "12345678-1234-4abc-8def-123456789012" });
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

    await runCommand(openAuthConnectionCommand, []);

    expect(JSON.parse(stdout.output)).toEqual({
      consoleUrl:
        "https://console.tailor.tech/workspaces/12345678-1234-4abc-8def-123456789012/services/auth-connections",
      workspaceId: "12345678-1234-4abc-8def-123456789012",
      opened,
    });
  });

  test("allows a missing profile when the workspace ID is overridden", async () => {
    using stdout = captureStdout();
    using _stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    using _json = jsonMode();

    const result = await runCommand(openAuthConnectionCommand, [
      "--profile",
      "missing",
      "--workspace-id",
      "12345678-1234-4abc-8def-123456789012",
    ]);

    expect(result.success).toBe(true);
    expect(JSON.parse(stdout.output)).toMatchObject({
      consoleUrl:
        "https://console.tailor.tech/workspaces/12345678-1234-4abc-8def-123456789012/services/auth-connections",
    });
  });
});
