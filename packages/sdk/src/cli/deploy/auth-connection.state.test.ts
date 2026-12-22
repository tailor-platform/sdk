import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { applyAuthConnections, planAuthConnections } from "./auth-connection";
import { loadSecretsState, type SecretsStateScope } from "./secrets-state";
import type { AuthService } from "#/cli/services/auth/service";
import type { DeployOwner } from "./label";

const { dist, getDistDir } = vi.hoisted(() => {
  const dist = { dir: "" };
  return { dist, getDistDir: vi.fn(() => dist.dir) };
});

vi.mock("#/cli/bundler/dist-dir", () => ({ getDistDir }));

vi.mock(import("#/cli/process/package-json"), () => ({
  readPackageJson: async () => ({ version: "1.0.0" }),
}));

const stateScope = {
  workspaceId: "ws-1",
  applicationId: "app-1",
  applicationName: "my-app",
  configPath: "/proj/app/tailor.config.ts",
} satisfies SecretsStateScope;

const owner: DeployOwner = {
  kind: "application",
  name: stateScope.applicationName,
  id: stateScope.applicationId,
};

const providerUrl = "https://idp.example.com";

// A workspace that keeps each connection's secret, which the Platform never returns.
function fakeWorkspace() {
  const secrets = new Map<string, string>();
  const labels = new Map<string, Record<string, string>>();
  const client = mockOperatorClient({
    listAuthConnections: async () => ({
      connections: [...secrets.keys()].map((name) => ({
        name,
        config: {
          case: "oauth2" as const,
          value: {
            providerUrl,
            issuerUrl: providerUrl,
            clientId: "client-id",
            authUrl: "",
            tokenUrl: "",
          },
        },
      })),
      nextPageToken: "",
    }),
    getMetadata: async ({ trn }) => ({ metadata: { labels: { ...labels.get(trn ?? "") } } }),
    setMetadata: async (request) => {
      labels.set(request.trn ?? "", { ...request.labels });
      return {};
    },
    createAuthConnection: async ({ connection }) => {
      if (connection?.config?.case !== "oauth2") return {};
      secrets.set(connection.name ?? "", connection.config.value.clientSecret ?? "");
      return {};
    },
    updateAuthConnection: async ({ connection, updateMask }) => {
      if (
        connection?.config?.case === "oauth2" &&
        updateMask?.paths?.includes("oauth2.client_secret")
      ) {
        secrets.set(connection.name ?? "", connection.config.value.clientSecret ?? "");
      }
      return {};
    },
    deleteAuthConnection: async ({ connectionName }) => {
      secrets.delete(connectionName ?? "");
      return {};
    },
  });

  async function deploy(declared: Record<string, string>) {
    const connections = Object.fromEntries(
      Object.entries(declared).map(([name, clientSecret]) => [
        name,
        {
          type: "oauth2",
          providerUrl,
          issuerUrl: providerUrl,
          clientId: "client-id",
          clientSecret,
        },
      ]),
    );
    const plan = await planAuthConnections(client, stateScope, owner, [
      { name: "auth-a", connections } as unknown as AuthService,
    ]);
    await applyAuthConnections(client, plan, "create-update");
    await applyAuthConnections(client, plan, "delete-resources");
  }

  return { client, deploy, secrets };
}

describe("auth connection secrets after a deploy that stopped half-way", () => {
  beforeEach(() => {
    dist.dir = tempDirForTest("tailor-test-auth-connection-state-");
  });

  test("writes a reverted secret again when the deploy that replaced it failed on another connection", async () => {
    const workspace = fakeWorkspace();
    await workspace.deploy({ a: "secret-one", b: "secret-one" });

    workspace.client.updateAuthConnection.mockImplementationOnce(async ({ connection }) => {
      workspace.secrets.set(connection?.name ?? "", "secret-two");
      return {};
    });
    workspace.client.updateAuthConnection.mockRejectedValueOnce(new Error("update failed"));
    await expect(workspace.deploy({ a: "secret-two", b: "secret-two" })).rejects.toThrow(
      "update failed",
    );
    expect(Object.fromEntries(workspace.secrets)).toEqual({ a: "secret-two", b: "secret-one" });

    await workspace.deploy({ a: "secret-one", b: "secret-one" });

    expect(Object.fromEntries(workspace.secrets)).toEqual({ a: "secret-one", b: "secret-one" });
  });

  test("writes the declared secret after a delete and a create whose answers were lost", async () => {
    const workspace = fakeWorkspace();
    await workspace.deploy({ a: "secret-one" });

    workspace.client.deleteAuthConnection.mockImplementationOnce(async ({ connectionName }) => {
      workspace.secrets.delete(connectionName ?? "");
      throw new Error("delete answer lost");
    });
    await expect(workspace.deploy({})).rejects.toThrow("delete answer lost");

    workspace.client.createAuthConnection.mockImplementationOnce(async ({ connection }) => {
      workspace.secrets.set(connection?.name ?? "", "secret-two");
      throw new Error("create answer lost");
    });
    await expect(workspace.deploy({ a: "secret-two" })).rejects.toThrow("create answer lost");

    await workspace.deploy({ a: "secret-one" });

    expect(Object.fromEntries(workspace.secrets)).toEqual({ a: "secret-one" });
  });

  test("keeps the hash of a connection whose secret the failed deploy did not send", async () => {
    const workspace = fakeWorkspace();
    await workspace.deploy({ a: "secret-one", b: "secret-one" });
    const stored = loadSecretsState(stateScope).connections?.a;
    expect(stored).toBeDefined();

    workspace.client.updateAuthConnection.mockRejectedValueOnce(new Error("update failed"));
    await expect(workspace.deploy({ a: "secret-one", b: "secret-two" })).rejects.toThrow(
      "update failed",
    );

    expect(loadSecretsState(stateScope).connections?.a).toBe(stored);
  });
});
