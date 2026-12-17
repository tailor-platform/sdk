import { Code, ConnectError } from "@connectrpc/connect";
import { runCommand } from "@politty/zod";
import { describe, expect, test, vi } from "vitest";
import { SKIP_CONFIRMATION_SUGGESTION } from "#/cli/args/args";
import { loadConfigFile, type LoadedConfig } from "#/cli/config/config-loader";
import { CLIError } from "#/cli/errors/errors";
import { reportWarning } from "#/cli/errors/warnings";
import { captureStdout } from "#/cli/test-helpers/capture-output";
import { fakeCliDeps, type FakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest, testWorkspaceId } from "#/cli/test-helpers/platform-login";
import { silenceLogger } from "#/cli/test-helpers/silence-logger";
import { prompt } from "#/cli/ui/prompt";
import { rotateMachineUserSecretWith, rotateSecretCommand } from "./rotate-secret";

vi.mock("#/cli/config/config-loader", () => ({
  loadConfigFile: vi.fn(),
}));

vi.mock("#/cli/ui/prompt", () => ({
  prompt: { text: vi.fn() },
}));

let deps: FakeCliDeps;

function mockContextClient() {
  const client = mockOperatorClient({
    rotateAuthMachineUserClientSecret: {
      machineUser: { name: "bot", clientId: "client-id", clientSecret: "new-secret" },
    },
  });
  platformLoginForTest({ workspaceId: testWorkspaceId });
  deps = fakeCliDeps({ client });
  return client;
}

describe("machineuser rotate-secret command", () => {
  test("rotates a qualified machine user without loading the config file", async () => {
    const client = mockContextClient();
    using _json = jsonMode();
    using stdout = captureStdout();

    const result = await runCommand(rotateSecretCommand, ["my-auth/bot", "--yes"], { deps });

    expect(result.success).toBe(true);
    expect(loadConfigFile).not.toHaveBeenCalled();
    expect(client.rotateAuthMachineUserClientSecret).toHaveBeenCalledWith({
      workspaceId: testWorkspaceId,
      authNamespace: "my-auth",
      name: "bot",
    });
    expect(JSON.parse(stdout.output)).toEqual({
      authNamespace: "my-auth",
      name: "bot",
      clientId: "client-id",
      clientSecret: "new-secret",
    });
  });

  test("resolves the Auth service of a bare name from the config file", async () => {
    const client = mockContextClient();
    vi.mocked(loadConfigFile).mockResolvedValue({
      kind: "config",
      config: { name: "my-app", auth: { name: "app-auth", machineUsers: {} } } as LoadedConfig,
      plugins: [],
    });

    const result = await runCommand(rotateSecretCommand, ["bot", "--yes"], { deps });

    expect(result.success).toBe(true);
    expect(client.rotateAuthMachineUserClientSecret).toHaveBeenCalledWith(
      expect.objectContaining({ authNamespace: "app-auth", name: "bot" }),
    );
  });

  test("suggests <auth>/<name> when a bare name has no config file to resolve it", async () => {
    const client = mockContextClient();
    vi.mocked(loadConfigFile).mockRejectedValue(
      CLIError({ code: "CONFIG_NOT_FOUND", message: "Configuration file not found" }),
    );

    const result = await runCommand(rotateSecretCommand, ["bot", "--yes"], { deps });

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({
      code: "NAMESPACE_REQUIRED",
      suggestion: expect.stringContaining("<auth>/<name>"),
    });
    expect(client.rotateAuthMachineUserClientSecret).not.toHaveBeenCalled();
  });

  test("rotates only when the entered name matches", async () => {
    const client = mockContextClient();
    vi.mocked(prompt.text).mockResolvedValue("other");

    const result = await runCommand(rotateSecretCommand, ["my-auth/bot"], { deps });

    expect(prompt.text).toHaveBeenCalledWith({
      message: 'Enter the machine user name to confirm the secret rotation ("my-auth/bot"):',
      suggestion: SKIP_CONFIRMATION_SUGGESTION,
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ code: "MACHINE_USER_SECRET_ROTATION_CANCELLED" });
    expect(client.rotateAuthMachineUserClientSecret).not.toHaveBeenCalled();

    vi.mocked(prompt.text).mockResolvedValue("my-auth/bot");

    const matched = await runCommand(rotateSecretCommand, ["my-auth/bot"], { deps });

    expect(matched.success).toBe(true);
    expect(client.rotateAuthMachineUserClientSecret).toHaveBeenCalledTimes(1);
  });

  test("warns that the old secret may be revoked when the rotation outcome is unknown", async () => {
    const client = mockContextClient();
    client.rotateAuthMachineUserClientSecret.mockRejectedValue(
      new ConnectError("deadline exceeded", Code.DeadlineExceeded),
    );

    const result = await runCommand(rotateSecretCommand, ["my-auth/bot", "--yes"], { deps });

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ code: "MACHINE_USER_SECRET_ROTATION_UNCERTAIN" });
  });

  test("passes through an error that refused the rotation", async () => {
    const client = mockContextClient();
    client.rotateAuthMachineUserClientSecret.mockRejectedValue(
      new ConnectError("denied", Code.PermissionDenied),
    );

    const result = await runCommand(rotateSecretCommand, ["my-auth/bot", "--yes"], { deps });

    expect(result.success).toBe(false);
    expect(result.error).toBeInstanceOf(ConnectError);
  });

  test("reports a machine user the platform does not find", async () => {
    const client = mockContextClient();
    client.rotateAuthMachineUserClientSecret.mockRejectedValue(
      new ConnectError("not found", Code.NotFound),
    );

    const result = await runCommand(rotateSecretCommand, ["my-auth/bot", "--yes"], { deps });

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ code: "MACHINE_USER_NOT_FOUND" });
  });
});

describe("rotateMachineUserSecret", () => {
  test("returns the rotated machine user without asking for confirmation", async () => {
    mockContextClient();

    await expect(rotateMachineUserSecretWith(deps, { name: "my-auth/bot" })).resolves.toEqual({
      authNamespace: "my-auth",
      name: "bot",
      clientId: "client-id",
      clientSecret: "new-secret",
    });
    expect(prompt.text).not.toHaveBeenCalled();
  });

  test("returns the warnings it reported in the result and the JSON output", async () => {
    const client = mockContextClient();
    const warning = {
      type: "envValueLooksLikeCredential",
      message: "env.TOKEN looks like a randomly generated credential.",
      context: { path: "env.TOKEN", configPath: "tailor.config.ts" },
    } as const;
    const rotateWarning = async () => {
      reportWarning(warning);
      return { machineUser: { name: "bot", clientId: "client-id", clientSecret: "new-secret" } };
    };
    client.rotateAuthMachineUserClientSecret
      .mockImplementationOnce(rotateWarning)
      .mockImplementationOnce(rotateWarning);
    using _logger = silenceLogger("warn");
    using _json = jsonMode();
    using stdout = captureStdout();

    const result = await rotateMachineUserSecretWith(deps, { name: "my-auth/bot" });
    await runCommand(rotateSecretCommand, ["my-auth/bot", "--yes"], { deps });

    expect(result.warnings).toEqual([warning]);
    expect(JSON.parse(stdout.output)).toEqual(expect.objectContaining({ warnings: [warning] }));
  });

  test("rejects with its signal's reason, rotating nothing, when the signal aborts before the rotation", async () => {
    const client = mockContextClient();
    const controller = new AbortController();
    const reason = new Error("stopped");
    deps.initOperatorClient.mockImplementation(async () => {
      controller.abort(reason);
      return client;
    });

    await expect(
      rotateMachineUserSecretWith(deps, { name: "my-auth/bot", signal: controller.signal }),
    ).rejects.toBe(reason);
    expect(client.rotateAuthMachineUserClientSecret).not.toHaveBeenCalled();
  });
});
