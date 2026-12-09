import { runCommand } from "@politty/zod";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { SKIP_CONFIRMATION_SUGGESTION } from "#/cli/args/args";
import { captureStdout } from "#/cli/test-helpers/capture-output";
import { fakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest } from "#/cli/test-helpers/platform-login";
import { prompt } from "#/cli/ui/prompt";
import { restoreCommand, restoreWorkspace } from "./restore";

vi.mock("#/cli/ui/prompt", () => ({
  prompt: {
    text: vi.fn(),
  },
}));

vi.mock("#/cli/args/readonly-guard", () => ({
  assertWritable: vi.fn(),
}));

const workspaceId = "12345678-1234-4abc-8def-123456789012";

describe("workspace restore command", () => {
  beforeEach(() => {
    platformLoginForTest();
  });

  test("fails without restoring when the confirmation is not yes", async () => {
    const client = mockOperatorClient({ restoreWorkspace: {} });
    const deps = fakeCliDeps({ client });
    vi.mocked(prompt.text).mockResolvedValue("no");

    const result = await runCommand(restoreCommand, ["--workspace-id", workspaceId], { deps });

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ code: "WORKSPACE_RESTORATION_CANCELLED" });
    expect(prompt.text).toHaveBeenCalledWith(
      expect.objectContaining({ suggestion: SKIP_CONFIRMATION_SUGGESTION }),
    );
    expect(client.restoreWorkspace).not.toHaveBeenCalled();
  });

  test("restores when the confirmation is yes", async () => {
    const client = mockOperatorClient({ restoreWorkspace: {} });
    const deps = fakeCliDeps({ client });
    vi.mocked(prompt.text).mockResolvedValue("yes");

    const result = await runCommand(restoreCommand, ["--workspace-id", workspaceId], { deps });

    expect(result.success).toBe(true);
    expect(client.restoreWorkspace).toHaveBeenCalledWith({ workspaceId });
  });

  test("prints the restored workspace under JSON output", async () => {
    const client = mockOperatorClient({ restoreWorkspace: {} });
    const deps = fakeCliDeps({ client });
    using _json = jsonMode();
    using stdout = captureStdout();

    const result = await runCommand(restoreCommand, ["--workspace-id", workspaceId, "--yes"], {
      deps,
    });

    expect(result.success).toBe(true);
    expect(JSON.parse(stdout.output)).toEqual({ changed: true, workspaceId });
  });

  test("returns the restored workspace from the programmatic API", async () => {
    const client = mockOperatorClient({ restoreWorkspace: {} });
    vi.mocked(initOperatorClient).mockResolvedValue(client);

    const result = await restoreWorkspace({ workspaceId });

    expect(result).toEqual({ changed: true, workspaceId });
    expect(client.restoreWorkspace).toHaveBeenCalledWith({ workspaceId });
  });
});
