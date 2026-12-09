import { Code, ConnectError } from "@connectrpc/connect";
import { runCommand } from "@politty/zod";
import { aroundEach, describe, expect, test, vi } from "vitest";
import { assertWritable } from "#/cli/args/readonly-guard";
import { CLIError } from "#/cli/errors/errors";
import { fakeCliDeps, type FakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient, type OperatorClientMocks } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest } from "#/cli/test-helpers/platform-login";
import { dismissCommand } from "./dismiss";

vi.mock("#/cli/args/readonly-guard", () => ({ assertWritable: vi.fn() }));

const ID = "0d2c0f1e-5c2b-4e3a-9c1d-2f6a7b8c9d0e";

let deps: FakeCliDeps;

function mockClient(
  dismissMyNotification: OperatorClientMocks<"dismissMyNotification">["dismissMyNotification"] = {},
) {
  const client = mockOperatorClient({ dismissMyNotification });
  deps.initOperatorClient.mockResolvedValue(client);
  return client.dismissMyNotification;
}

describe("notification dismiss", () => {
  aroundEach(async (runTest) => {
    platformLoginForTest();
    vi.clearAllMocks();
    deps = fakeCliDeps();
    vi.mocked(assertWritable).mockResolvedValue(undefined);
    await runTest();
    vi.unstubAllEnvs();
  });

  test("refuses on a read-only profile before calling the platform", async () => {
    const dismiss = mockClient();
    vi.mocked(assertWritable).mockRejectedValue(
      CLIError({ code: "PROFILE_READONLY", message: "read-only" }),
    );

    const result = await runCommand(dismissCommand, [ID, "--profile", "ro"], { deps });

    expect(result.success).toBe(false);
    expect(assertWritable).toHaveBeenCalledWith({ profile: "ro" });
    expect(dismiss).not.toHaveBeenCalled();
  });

  test("dismisses the notification and reports success", async () => {
    const dismiss = mockClient();
    const stderr: string[] = [];
    using _stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderr.push(String(chunk));
      return true;
    });

    const result = await runCommand(dismissCommand, [ID], { deps });

    expect(result.success).toBe(true);
    expect(dismiss).toHaveBeenCalledExactlyOnceWith({ notificationId: ID });
    expect(stderr.join("")).toContain(ID);
  });

  test("prints a mutation result in JSON mode", async () => {
    mockClient();
    using _json = jsonMode();
    using logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    const result = await runCommand(dismissCommand, [ID], { deps });

    expect(result.success).toBe(true);
    expect(JSON.parse(logSpy.mock.calls[0]?.[0] as string)).toEqual({ changed: true, id: ID });
  });

  test("reports NOTIFICATION_NOT_FOUND when the platform answers NotFound", async () => {
    mockClient(() => Promise.reject(new ConnectError("gone", Code.NotFound)));
    using _json = jsonMode();

    const result = await runCommand(dismissCommand, [ID], { deps });

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ code: "NOTIFICATION_NOT_FOUND" });
  });

  test("rejects an id that is not a UUID", async () => {
    mockClient();
    using _json = jsonMode();

    const result = await runCommand(dismissCommand, ["nope"], { deps });

    expect(result.success).toBe(false);
  });
});
