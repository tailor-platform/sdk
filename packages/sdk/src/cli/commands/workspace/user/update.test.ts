import { runCommand } from "@politty/zod";
import { describe, expect, test, vi } from "vitest";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { captureStdout } from "#/cli/test-helpers/capture-output";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { silenceLogger } from "#/cli/test-helpers/silence-logger";
import { updateCommand } from "./update";

vi.mock("#/cli/platform/operator-context", () => ({
  loadOperatorWorkspaceContext: vi.fn(),
}));

vi.mock("#/cli/args/readonly-guard", () => ({
  assertWritable: vi.fn(),
}));

describe("workspace user update", () => {
  test("prints the user, role, and workspace under JSON output", async () => {
    vi.mocked(loadOperatorWorkspaceContext).mockResolvedValue({
      client: mockOperatorClient({ updateWorkspacePlatformUser: {} }),
      workspaceId: "workspace-1",
    });
    using _json = jsonMode();
    using _logger = silenceLogger("success");
    using stdout = captureStdout();

    const result = await runCommand(updateCommand, [
      "--email",
      "user@example.com",
      "--role",
      "editor",
    ]);

    expect(result.success).toBe(true);
    expect(JSON.parse(stdout.output)).toEqual({
      changed: true,
      workspaceId: "workspace-1",
      email: "user@example.com",
      role: "editor",
    });
  });
});
