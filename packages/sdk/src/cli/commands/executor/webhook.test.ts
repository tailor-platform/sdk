import { runCommand } from "@politty/zod";
import { aroundEach, describe, expect, test, vi } from "vitest";
import { fetchPaged } from "#/cli/platform/client";
import { captureStdout } from "#/cli/test-helpers/capture-output";
import { fakeCliDeps, type FakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest, testWorkspaceId } from "#/cli/test-helpers/platform-login";
import { logger } from "#/cli/ui/logger";
import { webhookCommand } from "./webhook";
import type * as ClientModule from "#/cli/platform/client";

vi.mock("#/cli/platform/client", async (importOriginal) => ({
  ...(await importOriginal<typeof ClientModule>()),
  fetchPaged: vi.fn(),
}));

describe("executor webhook list", () => {
  let deps: FakeCliDeps;

  aroundEach(async (runTest) => {
    deps = fakeCliDeps({ client: mockOperatorClient({}) });
    vi.mocked(fetchPaged).mockResolvedValue([
      { executorName: "on-webhook", url: "https://example.com/hook", disabled: false },
    ]);
    await runTest();
  });

  test("keeps the run's profile on the trigger hint", async () => {
    platformLoginForTest({ profiles: { dev: { workspaceId: testWorkspaceId } } });
    using _platform = vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    using _stdout = captureStdout();
    using info = vi.spyOn(logger, "info").mockImplementation(() => undefined);

    const result = await runCommand(webhookCommand, ["list", "--profile", "dev"], { deps });

    expect(result.success).toBe(true);
    expect(info).toHaveBeenCalledWith(
      `To test a webhook, run \`tailor executor trigger '<name>' -d '{"key":"value"}' --profile=dev\``,
    );
  });

  test("leaves the trigger hint without a profile when the run selected none", async () => {
    platformLoginForTest({ workspaceId: testWorkspaceId });
    using _platform = vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    using _stdout = captureStdout();
    using info = vi.spyOn(logger, "info").mockImplementation(() => undefined);

    const result = await runCommand(webhookCommand, ["list"], { deps });

    expect(result.success).toBe(true);
    expect(info).toHaveBeenCalledWith(
      `To test a webhook, run \`tailor executor trigger '<name>' -d '{"key":"value"}' --workspace-id=${testWorkspaceId}\``,
    );
  });

  test("names a PowerShell and a cmd.exe trigger command when the Windows shells quote the profile differently", async () => {
    platformLoginForTest({ profiles: { dev$1: { workspaceId: testWorkspaceId } } });
    using _platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    using _stdout = captureStdout();
    using info = vi.spyOn(logger, "info").mockImplementation(() => undefined);

    const result = await runCommand(webhookCommand, ["list", "--profile", "dev$1"], { deps });

    expect(result.success).toBe(true);
    expect(info).toHaveBeenCalledWith(
      `To test a webhook, run \`cmd /d /s /c 'tailor executor trigger "<name>" -d "{""key"":""value""}" "--profile=dev$1"'\` in PowerShell or \`tailor executor trigger "<name>" -d "{""key"":""value""}" "--profile=dev$1"\` in cmd.exe`,
    );
  });
});
