import { Code, ConnectError } from "@connectrpc/connect";
import { runCommand } from "@politty/zod";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { captureStderr, captureStdout } from "#/cli/test-helpers/capture-output";
import { fakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { deployLock } from "#/cli/test-helpers/deploy-lock";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest, testWorkspaceId } from "#/cli/test-helpers/platform-login";
import { prompt } from "#/cli/ui/prompt";
import { getLockCommand } from "./get";
import { releaseLockCommand } from "./release";

vi.mock("#/cli/ui/prompt", () => ({ prompt: { confirm: vi.fn() } }));

let client: ReturnType<typeof lockedClient>;

function lockedClient() {
  return mockOperatorClient({
    getDeployLock: { lock: deployLock({ description: "https://ci.example/runs/1" }) },
    forceReleaseDeployLock: {},
  });
}

beforeEach(() => {
  platformLoginForTest({ workspaceId: testWorkspaceId });
  client = lockedClient();
});

describe("workspace lock get", () => {
  const get = () => runCommand(getLockCommand, [], { deps: fakeCliDeps({ client }) });

  test("shows the run that holds the lock", async () => {
    using _json = jsonMode();
    using stdout = captureStdout();

    expect((await get()).error).toBeUndefined();

    expect(JSON.parse(stdout.output)).toEqual({
      workspaceId: testWorkspaceId,
      locked: true,
      lockId: "lock-id",
      user: "alice@example.com",
      operation: "deploy",
      description: "https://ci.example/runs/1",
      acquiredAt: "2026-12-24T10:02:13Z",
      expiresAt: "2026-12-24T10:05:40Z",
    });
  });

  test("tells that nobody holds it", async () => {
    client.getDeployLock.mockResolvedValue({});
    using stdout = captureStdout();
    {
      using _json = jsonMode();
      await get();
    }
    expect(JSON.parse(stdout.output)).toEqual({ workspaceId: testWorkspaceId, locked: false });

    using _json = jsonMode(false);
    using stderr = captureStderr();
    await get();
    expect(stderr.output).toContain("No run holds the deploy lock");
  });

  test("reports a workspace that does not exist", async () => {
    client.getDeployLock.mockRejectedValue(new ConnectError("not found", Code.NotFound));

    expect((await get()).error).toMatchObject({ code: "WORKSPACE_NOT_FOUND" });
  });
});

describe("workspace lock release", () => {
  const release = (...args: string[]) =>
    runCommand(releaseLockCommand, args, { deps: fakeCliDeps({ client }) });

  test("releases the lock it names once confirmed, after telling whose it is", async () => {
    using stderr = captureStderr();
    vi.mocked(prompt.confirm).mockResolvedValueOnce(false).mockResolvedValueOnce(true);

    const declined = await release("--lock-id", "lock-id");
    expect(declined.error).toMatchObject({ code: "DEPLOY_LOCK_RELEASE_CANCELLED" });
    expect(client.forceReleaseDeployLock).not.toHaveBeenCalled();
    expect(stderr.output).toContain("alice@example.com");

    expect((await release("--lock-id", "lock-id")).error).toBeUndefined();
    expect(client.forceReleaseDeployLock).toHaveBeenCalledExactlyOnceWith({
      workspaceId: testWorkspaceId,
      lockId: "lock-id",
    });
  });

  test("skips the confirmation with --yes and prints the lock under JSON output", async () => {
    using _json = jsonMode();
    using stdout = captureStdout();
    using _stderr = captureStderr();

    expect((await release("--lock-id", "lock-id", "--yes")).error).toBeUndefined();

    expect(prompt.confirm).not.toHaveBeenCalled();
    expect(JSON.parse(stdout.output)).toEqual({
      changed: true,
      workspaceId: testWorkspaceId,
      lockId: "lock-id",
    });
  });

  test("leaves a lock taken since alone", async () => {
    using _stderr = captureStderr();

    const earlier = await release("--lock-id", "earlier-lock-id", "--yes");
    expect(earlier.error).toMatchObject({
      code: "DEPLOY_LOCK_NOT_CURRENT",
      context: { lockId: "earlier-lock-id", holder: { lockId: "lock-id" } },
    });
    expect(client.forceReleaseDeployLock).not.toHaveBeenCalled();

    client.forceReleaseDeployLock.mockRejectedValue(
      new ConnectError("not current", Code.FailedPrecondition),
    );
    const raced = await release("--lock-id", "lock-id", "--yes");
    expect(raced.error).toMatchObject({ code: "DEPLOY_LOCK_NOT_CURRENT" });
  });

  test("fails when the Platform does not answer", async () => {
    using _stderr = captureStderr();
    const down = new ConnectError("down", Code.Unavailable);
    client.forceReleaseDeployLock.mockRejectedValue(down);

    expect((await release("--lock-id", "lock-id", "--yes")).error).toBe(down);
  });
});
