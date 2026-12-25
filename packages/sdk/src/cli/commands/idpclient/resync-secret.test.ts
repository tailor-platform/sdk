import { Code, ConnectError } from "@connectrpc/connect";
import { runCommand } from "@politty/zod";
import { describe, expect, test } from "vitest";
import { reportWarning } from "#/cli/errors/warnings";
import { captureStdout } from "#/cli/test-helpers/capture-output";
import { fakeCliDeps, type FakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { deployLockRpcs } from "#/cli/test-helpers/deploy-lock";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest, testWorkspaceId } from "#/cli/test-helpers/platform-login";
import { silenceLogger } from "#/cli/test-helpers/silence-logger";
import { resyncIdPClientSecretWith, resyncSecretCommand } from "./resync-secret";

let deps: FakeCliDeps;

function mockContextClient() {
  const client = mockOperatorClient({
    ...deployLockRpcs(),
    listAuthServices: { authServices: [{ namespace: { name: "app-auth" } }], nextPageToken: "" },
    listAuthIDPConfigs: {
      idpConfigs: [
        {
          name: "builtin",
          config: {
            config: {
              case: "oidc",
              value: {
                clientIdKey: "client-id",
                clientSecretKey: { vaultName: "idp-idp-web", secretKey: "client-secret-idp-web" },
              },
            },
          },
        },
      ],
      nextPageToken: "",
    },
    getIdPClient: {
      client: { name: "web", clientId: "client-id", clientSecret: "current-secret" },
    },
    getSecretManagerVault: { vault: { name: "idp-idp-web" } },
    updateSecretManagerSecret: {},
  });
  platformLoginForTest({ workspaceId: testWorkspaceId });
  deps = fakeCliDeps({ client });
  return client;
}

describe("idpclient resync-secret command", () => {
  test("writes the client's current secret to its vault without rotating", async () => {
    const client = mockContextClient();

    const result = await runCommand(resyncSecretCommand, ["idp/web"], { deps });

    expect(result.success).toBe(true);
    const request = { workspaceId: testWorkspaceId, namespaceName: "idp", name: "web" };
    expect(client.getIdPClient).toHaveBeenCalledWith(request);
    expect(client.getIdPClient.mock.calls).toEqual(
      client.getIdPClient.mock.calls.map(() => [request]),
    );
    expect(client.updateSecretManagerSecret).toHaveBeenCalledWith({
      workspaceId: testWorkspaceId,
      secretmanagerVaultName: "idp-idp-web",
      secretmanagerSecretName: "client-secret-idp-web",
      secretmanagerSecretValue: "current-secret",
    });
  });

  test("refuses a vault no built-in IdP reads for the client unless --vault-name names it", async () => {
    const client = mockContextClient();
    client.listAuthIDPConfigs.mockResolvedValue({ idpConfigs: [], nextPageToken: "" });

    const refused = await runCommand(resyncSecretCommand, ["idp/web"], { deps });
    expect(refused.success).toBe(false);
    expect(refused.error).toMatchObject({
      code: "IDP_CLIENT_VAULT_UNREFERENCED",
      next: {
        command: "tailor",
        args: expect.arrayContaining(["resync-secret", "idp/web", "--vault-name", "idp-idp-web"]),
      },
    });
    expect(client.updateSecretManagerSecret).not.toHaveBeenCalled();

    const named = await runCommand(
      resyncSecretCommand,
      ["idp/web", "--vault-name", "idp-idp-web"],
      { deps },
    );
    expect(named.success).toBe(true);
    expect(client.updateSecretManagerSecret).toHaveBeenCalledTimes(1);
  });

  test("fails for a client that has no vault", async () => {
    const client = mockContextClient();
    client.getSecretManagerVault.mockRejectedValue(new ConnectError("not found", Code.NotFound));

    const result = await runCommand(resyncSecretCommand, ["idp/web"], { deps });

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({
      code: "IDP_CLIENT_VAULT_NOT_FOUND",
      context: { idpNamespace: "idp", idpClient: "web" },
    });
    expect(client.updateSecretManagerSecret).not.toHaveBeenCalled();
  });
});

describe("resyncIdPClientSecret", () => {
  test("names the vaultName option, without a rerun of the CLI, for a vault no built-in IdP reads", async () => {
    const client = mockContextClient();
    client.listAuthIDPConfigs.mockResolvedValue({ idpConfigs: [], nextPageToken: "" });

    const error = await resyncIdPClientSecretWith(deps, { name: "idp/web" }).catch(
      (error: unknown) => error,
    );

    expect(error).toMatchObject({
      code: "IDP_CLIENT_VAULT_UNREFERENCED",
      suggestion: "Pass idp-idp-web as `vaultName` / `--vault-name` to write the secret to it.",
    });
    expect(error).toHaveProperty("next", undefined);
  });

  test("returns the IdP client whose vault was written", async () => {
    mockContextClient();

    await expect(resyncIdPClientSecretWith(deps, { name: "idp/web" })).resolves.toEqual({
      workspaceId: testWorkspaceId,
      idpNamespace: "idp",
      name: "web",
    });
  });

  test("returns the warnings it reported in the result and the JSON output", async () => {
    const client = mockContextClient();
    const warning = {
      type: "envValueLooksLikeCredential",
      message: "env.TOKEN looks like a randomly generated credential.",
      context: { path: "env.TOKEN", configPath: "tailor.config.ts" },
    } as const;
    const writeWarning = async () => {
      reportWarning(warning);
      return {};
    };
    client.updateSecretManagerSecret
      .mockImplementationOnce(writeWarning)
      .mockImplementationOnce(writeWarning);
    using _logger = silenceLogger("warn", "success");
    using _json = jsonMode();
    using stdout = captureStdout();

    const result = await resyncIdPClientSecretWith(deps, { name: "idp/web" });
    await runCommand(resyncSecretCommand, ["idp/web"], { deps });

    expect(result.warnings).toEqual([warning]);
    expect(JSON.parse(stdout.output)).toEqual(expect.objectContaining({ warnings: [warning] }));
  });
});
