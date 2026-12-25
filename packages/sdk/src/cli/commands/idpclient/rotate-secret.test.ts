import { Code, ConnectError } from "@connectrpc/connect";
import { runCommand } from "@politty/zod";
import { describe, expect, test, vi } from "vitest";
import { SKIP_CONFIRMATION_SUGGESTION } from "#/cli/args/args";
import { loadConfigFile } from "#/cli/config/config-loader";
import { reportWarning } from "#/cli/errors/warnings";
import { deployLockLostError } from "#/cli/platform/deploy-lock-lease";
import { captureStderr, captureStdout } from "#/cli/test-helpers/capture-output";
import { fakeCliDeps, type FakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { deployLockRpcs } from "#/cli/test-helpers/deploy-lock";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest, testWorkspaceId } from "#/cli/test-helpers/platform-login";
import { silenceLogger } from "#/cli/test-helpers/silence-logger";
import { prompt } from "#/cli/ui/prompt";
import { rotateIdPClientSecretWith, rotateSecretCommand } from "./rotate-secret";

vi.mock("#/cli/config/config-loader", () => ({
  loadConfigFile: vi.fn(),
}));

vi.mock("#/cli/ui/prompt", () => ({
  prompt: { text: vi.fn() },
}));

function builtinIdPConfig(namespaceName: string, name: string, clientId = "client-id") {
  return {
    name: `${namespaceName}-${name}`,
    config: {
      config: {
        case: "oidc" as const,
        value: {
          clientIdKey: clientId,
          clientSecretKey: {
            vaultName: `idp-${namespaceName}-${name}`,
            secretKey: `client-secret-${namespaceName}-${name}`,
          },
        },
      },
    },
  };
}

let deps: FakeCliDeps;

function mockContextClient() {
  const client = mockOperatorClient({
    ...deployLockRpcs(),
    listAuthServices: { authServices: [{ namespace: { name: "app-auth" } }], nextPageToken: "" },
    listAuthIDPConfigs: {
      idpConfigs: [
        builtinIdPConfig("idp", "web"),
        builtinIdPConfig("my-idp", "web"),
        builtinIdPConfig("second", "web"),
      ],
      nextPageToken: "",
    },
    rotateIdPClientSecret: {
      client: { name: "web", clientId: "client-id", clientSecret: "new-secret" },
    },
    getSecretManagerVault: { vault: { name: "idp-idp-web" } },
    updateSecretManagerSecret: {},
    createSecretManagerSecret: {},
    getIdPClient: { client: { name: "web", clientId: "client-id", clientSecret: "new-secret" } },
  });
  platformLoginForTest({ workspaceId: testWorkspaceId });
  deps = fakeCliDeps({ client });
  return client;
}

describe("idpclient rotate-secret command", () => {
  test("rotates the secret and writes it to the vault tailor deploy keeps", async () => {
    const client = mockContextClient();
    using _json = jsonMode();
    using stdout = captureStdout();

    const result = await runCommand(rotateSecretCommand, ["idp/web", "--yes"], { deps });

    expect(result.success).toBe(true);
    expect(loadConfigFile).not.toHaveBeenCalled();
    expect(client.rotateIdPClientSecret).toHaveBeenCalledWith({
      workspaceId: testWorkspaceId,
      namespaceName: "idp",
      name: "web",
    });
    expect(client.updateSecretManagerSecret).toHaveBeenCalledWith({
      workspaceId: testWorkspaceId,
      secretmanagerVaultName: "idp-idp-web",
      secretmanagerSecretName: "client-secret-idp-web",
      secretmanagerSecretValue: "new-secret",
    });
    expect(JSON.parse(stdout.output)).toEqual({
      idpNamespace: "idp",
      name: "web",
      clientId: "client-id",
      clientSecret: "new-secret",
      vault: "updated",
    });
  });

  test("creates the secret in the vault when the vault has none", async () => {
    const client = mockContextClient();
    client.updateSecretManagerSecret.mockRejectedValue(
      new ConnectError("not found", Code.NotFound),
    );

    const result = await runCommand(rotateSecretCommand, ["idp/web", "--yes"], { deps });

    expect(result.success).toBe(true);
    expect(client.createSecretManagerSecret).toHaveBeenCalledWith(
      expect.objectContaining({ secretmanagerSecretValue: "new-secret" }),
    );
  });

  test("writes the client's current secret when another rotation replaced it meanwhile", async () => {
    const client = mockContextClient();
    client.getIdPClient.mockResolvedValue({
      client: { clientId: "client-id", clientSecret: "newer-secret" },
    });
    using _json = jsonMode();
    using stdout = captureStdout();

    const result = await runCommand(rotateSecretCommand, ["idp/web", "--yes"], { deps });

    expect(result.success).toBe(true);
    expect(client.updateSecretManagerSecret).toHaveBeenLastCalledWith(
      expect.objectContaining({ secretmanagerSecretValue: "newer-secret" }),
    );
    expect(JSON.parse(stdout.output)).toEqual({
      idpNamespace: "idp",
      name: "web",
      clientId: "client-id",
      clientSecret: "newer-secret",
      vault: "updated",
      replacedByConcurrentRotation: true,
      warnings: [
        {
          type: "idpClientSecretReplaced",
          message:
            'Another rotation replaced the secret of IdP client "idp/web" while this one ran. The returned secret is the client\'s current one.',
          context: { namespace: "idp", client: "web" },
        },
      ],
    });
  });

  test("fails when the secret keeps changing while it is written", async () => {
    const client = mockContextClient();
    let n = 0;
    client.getIdPClient.mockImplementation(async () => ({
      client: { clientId: "client-id", clientSecret: `changed-${n++}` },
    }));

    const result = await runCommand(rotateSecretCommand, ["idp/web", "--yes"], { deps });

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ code: "IDP_CLIENT_VAULT_UPDATE_FAILED" });
    expect(client.updateSecretManagerSecret).toHaveBeenCalledTimes(3);
  });

  test("only rotates a client that has no vault", async () => {
    const client = mockContextClient();
    client.getSecretManagerVault.mockRejectedValue(new ConnectError("not found", Code.NotFound));
    using _json = jsonMode();
    using stdout = captureStdout();

    const result = await runCommand(rotateSecretCommand, ["idp/web", "--yes"], { deps });

    expect(result.success).toBe(true);
    expect(client.updateSecretManagerSecret).not.toHaveBeenCalled();
    expect(JSON.parse(stdout.output)).toMatchObject({ vault: "no-vault" });
  });

  test("only rotates a client whose names are too long for a vault", async () => {
    const client = mockContextClient();
    const namespaceName = "i".repeat(63);
    const name = "c".repeat(63);
    client.getIdPClient.mockImplementation(async (request) =>
      request.namespaceName === namespaceName
        ? { client: { name, clientId: "client-id", clientSecret: "new-secret" } }
        : Promise.reject(new ConnectError("not found", Code.NotFound)),
    );

    await expect(
      rotateIdPClientSecretWith(deps, { name: `${namespaceName}/${name}` }),
    ).resolves.toMatchObject({ vault: "no-vault" });
    expect(client.getSecretManagerVault).not.toHaveBeenCalled();
  });

  test("refuses an existing vault no built-in IdP reads for the client before rotating", async () => {
    const client = mockContextClient();
    client.listAuthIDPConfigs.mockResolvedValue({
      idpConfigs: [builtinIdPConfig("idp", "web", "other-client-id")],
      nextPageToken: "",
    });

    const result = await runCommand(rotateSecretCommand, ["idp/web", "--yes"], { deps });

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({
      code: "IDP_CLIENT_VAULT_UNREFERENCED",
      next: {
        args: expect.arrayContaining(["rotate-secret", "idp/web", "--vault-name", "idp-idp-web"]),
      },
    });
    expect(client.rotateIdPClientSecret).not.toHaveBeenCalled();
  });

  test("writes a vault no built-in IdP reads when --vault-name names it", async () => {
    const client = mockContextClient();
    client.listAuthIDPConfigs.mockResolvedValue({ idpConfigs: [], nextPageToken: "" });

    const result = await runCommand(
      rotateSecretCommand,
      ["idp/web", "--vault-name", "idp-idp-web", "--yes"],
      { deps },
    );

    expect(result.success).toBe(true);
    expect(client.updateSecretManagerSecret).toHaveBeenCalledWith(
      expect.objectContaining({ secretmanagerVaultName: "idp-idp-web" }),
    );
  });

  test("refuses a --vault-name other than the vault tailor deploy creates for the client", async () => {
    const client = mockContextClient();

    const result = await runCommand(
      rotateSecretCommand,
      ["idp/web", "--vault-name", "api-keys", "--yes"],
      { deps },
    );

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({
      code: "IDP_CLIENT_VAULT_NAME_MISMATCH",
      suggestion:
        "Pass idp-idp-web as `vaultName` / `--vault-name`, or update other vaults with tailor secret update.",
    });
    expect(client.rotateIdPClientSecret).not.toHaveBeenCalled();
  });

  test("only rotates a client that has neither a vault nor a built-in IdP reading it", async () => {
    const client = mockContextClient();
    client.listAuthIDPConfigs.mockResolvedValue({ idpConfigs: [], nextPageToken: "" });
    client.getSecretManagerVault.mockRejectedValue(new ConnectError("not found", Code.NotFound));

    await expect(rotateIdPClientSecretWith(deps, { name: "idp/web" })).resolves.toMatchObject({
      vault: "no-vault",
      warnings: [
        {
          type: "idpClientVaultNotWritten",
          message: 'No vault was written for IdP client "idp/web", so only the client was updated.',
          suggestion: "Update every consumer of the client with the new secret.",
          context: { namespace: "idp", client: "web" },
        },
      ],
    });
    expect(client.updateSecretManagerSecret).not.toHaveBeenCalled();
  });

  test("reports an unverified sync when the secret cannot be read again after the write", async () => {
    const client = mockContextClient();
    client.getIdPClient
      .mockResolvedValueOnce({ client: { clientId: "client-id", clientSecret: "new-secret" } })
      .mockRejectedValue(new ConnectError("deadline exceeded", Code.DeadlineExceeded));
    using _json = jsonMode();
    using stdout = captureStdout();

    const result = await runCommand(rotateSecretCommand, ["idp/web", "--yes"], { deps });

    expect(result.success).toBe(false);
    expect(client.updateSecretManagerSecret).toHaveBeenCalledTimes(1);
    expect(JSON.parse(stdout.output)).toMatchObject({ clientSecret: "new-secret" });
    expect(result.error).toMatchObject({
      code: "IDP_CLIENT_VAULT_SYNC_UNVERIFIED",
      next: { args: expect.arrayContaining(["resync-secret", "idp/web"]) },
    });
  });

  test("prints the new secret and points to resync-secret when the vault write fails", async () => {
    const client = mockContextClient();
    client.updateSecretManagerSecret.mockRejectedValue(
      new ConnectError("unavailable", Code.Unavailable),
    );
    using _json = jsonMode();
    using stdout = captureStdout();

    const result = await runCommand(rotateSecretCommand, ["idp/web", "--yes"], { deps });

    expect(result.success).toBe(false);
    expect(JSON.parse(stdout.output)).toEqual({
      idpNamespace: "idp",
      name: "web",
      clientId: "client-id",
      clientSecret: "new-secret",
    });
    expect(result.error).toMatchObject({
      code: "IDP_CLIENT_VAULT_UPDATE_FAILED",
      next: {
        command: "tailor",
        args: expect.arrayContaining(["idpclient", "resync-secret", "idp/web"]),
      },
    });
  });

  test("prints the client's current secret when the vault write fails after another rotation", async () => {
    const client = mockContextClient();
    client.updateSecretManagerSecret.mockRejectedValue(
      new ConnectError("unavailable", Code.Unavailable),
    );
    client.getIdPClient.mockResolvedValue({
      client: { clientId: "client-id", clientSecret: "newer-secret" },
    });
    using _json = jsonMode();
    using stdout = captureStdout();

    const result = await runCommand(rotateSecretCommand, ["idp/web", "--yes"], { deps });

    expect(result.success).toBe(false);
    expect(JSON.parse(stdout.output)).toMatchObject({ clientSecret: "newer-secret" });
  });

  test("resolves the IdP service of a bare name from the config file", async () => {
    const client = mockContextClient();
    vi.mocked(loadConfigFile).mockResolvedValue({
      kind: "workspace",
      workspace: {
        idp: { first: { clients: ["admin"] }, second: { clients: ["web"] } },
      },
      plugins: [],
    } as unknown as Awaited<ReturnType<typeof loadConfigFile>>);

    const result = await runCommand(rotateSecretCommand, ["web", "--yes"], { deps });

    expect(result.success).toBe(true);
    expect(client.rotateIdPClientSecret).toHaveBeenCalledWith(
      expect.objectContaining({ namespaceName: "second", name: "web" }),
    );
  });

  test("refuses a client whose vault name another existing client shares", async () => {
    const client = mockContextClient();
    client.getIdPClient.mockImplementation(async (request) => {
      if (request.namespaceName === "aaa" && request.name === "bbb-ccc") {
        return { client: { name: "bbb-ccc" } };
      }
      throw new ConnectError("not found", Code.NotFound);
    });

    const result = await runCommand(rotateSecretCommand, ["aaa-bbb/ccc", "--yes"], { deps });

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({
      code: "IDP_CLIENT_VAULT_AMBIGUOUS",
      context: { sharedWith: ["aaa/bbb-ccc"] },
    });
    expect(client.rotateIdPClientSecret).not.toHaveBeenCalled();
  });

  test("looks up only the other splits the Platform accepts as names", async () => {
    const client = mockContextClient();

    const result = await runCommand(rotateSecretCommand, ["my-idp/web", "--yes"], { deps });

    expect(result.success).toBe(true);
    expect(client.getIdPClient).not.toHaveBeenCalledWith(
      expect.objectContaining({ namespaceName: "my", name: "idp-web" }),
    );
  });

  test("rotates only when the entered name matches", async () => {
    const client = mockContextClient();
    vi.mocked(prompt.text).mockResolvedValue("other");

    const result = await runCommand(rotateSecretCommand, ["idp/web"], { deps });

    expect(prompt.text).toHaveBeenCalledWith({
      message: 'Enter the IdP client name to confirm the secret rotation ("idp/web"):',
      suggestion: SKIP_CONFIRMATION_SUGGESTION,
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ code: "IDP_CLIENT_SECRET_ROTATION_CANCELLED" });
    expect(client.rotateIdPClientSecret).not.toHaveBeenCalled();

    vi.mocked(prompt.text).mockResolvedValue("idp/web");

    const matched = await runCommand(rotateSecretCommand, ["idp/web"], { deps });

    expect(matched.success).toBe(true);
    expect(client.rotateIdPClientSecret).toHaveBeenCalledTimes(1);
  });

  test("points to resync-secret when the rotation outcome is unknown", async () => {
    const client = mockContextClient();
    client.rotateIdPClientSecret.mockRejectedValue(
      new ConnectError("deadline exceeded", Code.DeadlineExceeded),
    );

    const result = await runCommand(rotateSecretCommand, ["idp/web", "--yes"], { deps });

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({
      code: "IDP_CLIENT_SECRET_ROTATION_UNCERTAIN",
      next: { args: expect.arrayContaining(["idpclient", "resync-secret", "idp/web"]) },
    });
  });

  test("passes through an error that rejected the rotation", async () => {
    const client = mockContextClient();
    client.rotateIdPClientSecret.mockRejectedValue(
      new ConnectError("denied", Code.PermissionDenied),
    );

    const result = await runCommand(rotateSecretCommand, ["idp/web", "--yes"], { deps });

    expect(result.success).toBe(false);
    expect(result.error).toBeInstanceOf(ConnectError);
  });

  test("reports a rotation not sent because the deploy lock was lost as such", async () => {
    const client = mockContextClient();
    client.rotateIdPClientSecret.mockRejectedValue(
      ConnectError.from(deployLockLostError(testWorkspaceId)),
    );

    const result = await runCommand(rotateSecretCommand, ["idp/web", "--yes"], { deps });

    expect(result.error).toMatchObject({ code: "DEPLOY_LOCK_LOST" });
  });

  test("reports a client the platform does not find", async () => {
    const client = mockContextClient();
    client.rotateIdPClientSecret.mockRejectedValue(new ConnectError("not found", Code.NotFound));

    const result = await runCommand(rotateSecretCommand, ["idp/web", "--yes"], { deps });

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ code: "IDP_CLIENT_NOT_FOUND" });
    expect(client.getSecretManagerVault).not.toHaveBeenCalled();
  });
});

describe("rotateIdPClientSecret", () => {
  test("returns the rotated client without asking for confirmation", async () => {
    mockContextClient();

    await expect(rotateIdPClientSecretWith(deps, { name: "idp/web" })).resolves.toEqual({
      idpNamespace: "idp",
      name: "web",
      clientId: "client-id",
      clientSecret: "new-secret",
      vault: "updated",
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
      return { client: { name: "web", clientId: "client-id", clientSecret: "new-secret" } };
    };
    client.rotateIdPClientSecret
      .mockImplementationOnce(rotateWarning)
      .mockImplementationOnce(rotateWarning);
    using _logger = silenceLogger("warn", "success");
    using _json = jsonMode();
    using stdout = captureStdout();

    const result = await rotateIdPClientSecretWith(deps, { name: "idp/web" });
    await runCommand(rotateSecretCommand, ["idp/web", "--yes"], { deps });

    expect(result.warnings).toEqual([warning]);
    expect(JSON.parse(stdout.output)).toEqual(expect.objectContaining({ warnings: [warning] }));
  });

  test("throws without printing the secret when the vault write fails", async () => {
    const client = mockContextClient();
    client.updateSecretManagerSecret.mockRejectedValue(
      new ConnectError("unavailable", Code.Unavailable),
    );
    client.getIdPClient.mockResolvedValue({
      client: { clientId: "client-id", clientSecret: "newer-secret" },
    });
    using stdout = captureStdout();
    using stderr = captureStderr();

    await expect(rotateIdPClientSecretWith(deps, { name: "idp/web" })).rejects.toMatchObject({
      code: "IDP_CLIENT_VAULT_UPDATE_FAILED",
    });
    expect(stdout.output).toBe("");
    expect(stderr.output).toBe("");
  });

  test("names the vaultName option, without a rerun of the CLI, for a vault no built-in IdP reads", async () => {
    const client = mockContextClient();
    client.listAuthIDPConfigs.mockResolvedValue({ idpConfigs: [], nextPageToken: "" });

    const error = await rotateIdPClientSecretWith(deps, { name: "idp/web" }).catch(
      (error: unknown) => error,
    );

    expect(error).toMatchObject({
      code: "IDP_CLIENT_VAULT_UNREFERENCED",
      suggestion: "Pass idp-idp-web as `vaultName` / `--vault-name` to write the secret to it.",
    });
    expect(error).toHaveProperty("next", undefined);
  });
});
