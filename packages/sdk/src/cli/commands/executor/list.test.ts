import { runCommand } from "@politty/zod";
import { aroundEach, describe, expect, test, vi } from "vitest";
import { fetchPaged } from "#/cli/platform/client";
import { captureStdout } from "#/cli/test-helpers/capture-output";
import { fakeCliDeps, type FakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest } from "#/cli/test-helpers/platform-login";
import { logger } from "#/cli/ui/logger";
import { listCommand } from "./list";
import type * as ClientModule from "#/cli/platform/client";
import type { ExecutorExecutor } from "@tailor-platform/tailor-proto/executor_resource_pb";

vi.mock("#/cli/platform/client", async (importOriginal) => ({
  ...(await importOriginal<typeof ClientModule>()),
  fetchPaged: vi.fn(),
}));

const workspaceId = "12345678-1234-4abc-8def-123456789012";

const webhookExecutor = {
  name: "on-webhook",
  disabled: false,
  triggerConfig: { config: { case: "incomingWebhook", value: {} } },
} as unknown as ExecutorExecutor;

describe("executor list", () => {
  let deps: FakeCliDeps;

  aroundEach(async (runTest) => {
    platformLoginForTest({ profiles: { dev: { workspaceId }, dev$1: { workspaceId } } });
    deps = fakeCliDeps({ client: mockOperatorClient({}) });
    vi.mocked(fetchPaged).mockResolvedValue([webhookExecutor]);
    await runTest();
  });

  test("names the run's profile and workspace in the webhook list hint", async () => {
    using _stdout = captureStdout();
    using info = vi.spyOn(logger, "info").mockImplementation(() => undefined);

    const result = await runCommand(
      listCommand,
      ["--profile", "dev", "--workspace-id", workspaceId],
      { deps },
    );

    expect(result.success).toBe(true);
    expect(info).toHaveBeenCalledWith(
      `To see webhook URLs, run \`tailor executor webhook list --workspace-id=${workspaceId} --profile=dev\``,
    );
  });

  test("names a PowerShell and a cmd.exe webhook list command when the Windows shells quote the profile differently", async () => {
    using _platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    using _stdout = captureStdout();
    using info = vi.spyOn(logger, "info").mockImplementation(() => undefined);

    const result = await runCommand(
      listCommand,
      ["--profile", "dev$1", "--workspace-id", workspaceId],
      { deps },
    );

    expect(result.success).toBe(true);
    expect(info).toHaveBeenCalledWith(
      `To see webhook URLs, run \`tailor executor webhook list --workspace-id=${workspaceId} '--profile=dev$1'\` in PowerShell or \`tailor executor webhook list --workspace-id=${workspaceId} "--profile=dev$1"\` in cmd.exe`,
    );
  });

  test("reports more executors beyond --limit after listing only the ones shown", async () => {
    const scheduleExecutor = {
      name: "nightly",
      disabled: false,
      triggerConfig: { config: { case: "schedule", value: {} } },
    } as unknown as ExecutorExecutor;
    vi.mocked(fetchPaged).mockResolvedValue([scheduleExecutor, webhookExecutor]);
    using stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    using info = vi.spyOn(logger, "info").mockImplementation(() => undefined);

    const result = await runCommand(listCommand, ["--workspace-id", workspaceId, "--limit", "1"], {
      deps,
    });

    expect(result.success).toBe(true);
    expect(fetchPaged).toHaveBeenCalledWith(expect.any(Function), { limit: 2 });
    const printed = stdout.mock.calls.map(([chunk]) => String(chunk)).join("");
    expect(printed).toContain("nightly");
    expect(printed).not.toContain("on-webhook");
    expect(info.mock.calls.map(([message]) => message)).toEqual([
      "More results exist beyond --limit 1. Raise --limit to see more.",
    ]);
    expect(info.mock.invocationCallOrder[0]).toBeGreaterThan(
      Math.max(...stdout.mock.invocationCallOrder),
    );
  });
});
