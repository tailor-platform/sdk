import { Code, ConnectError } from "@connectrpc/connect";
import { runCommand } from "@politty/zod";
import { describe, expect, test, vi } from "vitest";
import { fakeCliDeps, type FakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest, testWorkspaceId } from "#/cli/test-helpers/platform-login";
import { resyncIdPClientSecretWith, resyncSecretCommand } from "./resync-secret";

vi.mock("#/cli/args/readonly-guard", () => ({
  assertWritable: vi.fn(),
}));

let deps: FakeCliDeps;

function mockContextClient() {
  const client = mockOperatorClient({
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
    expect(refused.error).toMatchObject({ code: "IDP_CLIENT_VAULT_UNREFERENCED" });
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
    expect(result.error).toMatchObject({ code: "IDP_CLIENT_VAULT_NOT_FOUND" });
    expect(client.updateSecretManagerSecret).not.toHaveBeenCalled();
  });
});

describe("resyncIdPClientSecret", () => {
  test("returns the IdP client whose vault was written", async () => {
    mockContextClient();

    await expect(resyncIdPClientSecretWith(deps, { name: "idp/web" })).resolves.toEqual({
      workspaceId: testWorkspaceId,
      idpNamespace: "idp",
      name: "web",
    });
  });
});
