import { Code, ConnectError } from "@connectrpc/connect";
import { describe, test, expect, vi } from "vitest";
import { mockOperatorClient, type OperatorClientMocks } from "#/cli/test-helpers/operator-client";
import { silenceLogger } from "#/cli/test-helpers/silence-logger";
import { logger } from "#/cli/ui/logger";
import { applyIdP, idpClientSecretName, idpClientVaultName, planIdP } from "./idp";
import { applicationOwner } from "./label";
import type { Application } from "#/cli/services/application";
import type { PlanContext } from "./types";

vi.mock(import("#/cli/process/package-json"), () => ({
  readPackageJson: async () => ({ version: "1.0.0" }),
}));

describe("applyIdP phase separation", () => {
  function createMockClientWithSpies() {
    return mockOperatorClient({
      deleteIdPClient: {},
      deleteIdPService: {},
      deleteSecretManagerVault: {},
      createIdPService: {},
      createIdPClient: {},
      createSecretManagerVault: {},
      createSecretManagerSecret: {},
      setMetadata: {},
      getMetadata: { metadata: { labels: {} } },
    });
  }

  function createMockPlanResult() {
    return {
      changeSet: {
        service: {
          creates: [],
          updates: [],
          unchanged: [],
          deletes: [
            {
              name: "test-idp",
              request: {
                workspaceId: "test-workspace",
                namespaceName: "test-idp",
              },
            },
          ],
          title: "IdP Services",
          isEmpty: () => false,
          lines: () => [],
        },
        client: {
          creates: [],
          updates: [],
          deletes: [
            {
              name: "test-client",
              request: {
                workspaceId: "test-workspace",
                namespaceName: "test-idp",
                name: "test-client",
              },
            },
          ],
          title: "IdP Clients",
          isEmpty: () => false,
          lines: () => [],
        },
      },
      conflicts: [],
      unmanaged: [],
      resourceOwners: new Set<string>(),
    } as unknown as Awaited<ReturnType<typeof planIdP>>;
  }

  test.each([
    [
      "delete-resources phase deletes clients and vaults, but NOT services",
      "delete-resources",
      1,
      1,
      0,
    ],
    ["delete-services phase deletes ONLY services", "delete-services", 0, 0, 1],
    ["create-update phase does not delete anything", "create-update", 0, 0, 0],
  ] as const)("%s", async (_, phase, clientCalls, vaultCalls, serviceCalls) => {
    const client = createMockClientWithSpies();
    const planResult = createMockPlanResult();

    await applyIdP(client, planResult, phase);

    expect(client.deleteIdPClient).toHaveBeenCalledTimes(clientCalls);
    expect(client.deleteSecretManagerVault).toHaveBeenCalledTimes(vaultCalls);
    expect(client.deleteIdPService).toHaveBeenCalledTimes(serviceCalls);
  });

  test("delete-resources phase ignores a client vault that is already gone", async () => {
    const client = createMockClientWithSpies();
    client.deleteSecretManagerVault.mockRejectedValue(
      new ConnectError("vault not found", Code.NotFound),
    );

    await expect(
      applyIdP(client, createMockPlanResult(), "delete-resources"),
    ).resolves.toBeUndefined();

    expect(client.deleteSecretManagerVault).toHaveBeenCalledWith({
      workspaceId: "test-workspace",
      secretmanagerVaultName: "idp-test-idp-test-client",
    });
  });

  test("delete-resources phase deletes only the vault of a vault-only client delete", async () => {
    const client = createMockClientWithSpies();
    const planResult = createMockPlanResult();
    planResult.changeSet.client.deletes[0] = {
      ...planResult.changeSet.client.deletes[0]!,
      vaultOnly: true,
    };

    await applyIdP(client, planResult, "delete-resources");

    expect(client.deleteIdPClient).not.toHaveBeenCalled();
    expect(client.deleteSecretManagerVault).toHaveBeenCalledWith({
      workspaceId: "test-workspace",
      secretmanagerVaultName: "idp-test-idp-test-client",
    });
  });

  test("delete-resources phase propagates other errors from deleting a client vault", async () => {
    const client = createMockClientWithSpies();
    client.deleteSecretManagerVault.mockRejectedValue(
      new ConnectError("denied", Code.PermissionDenied),
    );

    await expect(applyIdP(client, createMockPlanResult(), "delete-resources")).rejects.toThrow(
      "denied",
    );
  });

  test("delete-resources phase keeps a client whose vault could not be deleted", async () => {
    const client = createMockClientWithSpies();
    client.deleteSecretManagerVault.mockRejectedValue(
      new ConnectError("denied", Code.PermissionDenied),
    );

    await expect(applyIdP(client, createMockPlanResult(), "delete-resources")).rejects.toThrow(
      "denied",
    );

    expect(client.deleteIdPClient).not.toHaveBeenCalled();
  });
});

describe("applyIdP allowedReturnOrigins placeholder resolution", () => {
  interface CreatePlanResultOptions {
    op: "create" | "update";
    origins: string[];
  }

  function createPlanResult(opts: CreatePlanResultOptions): Awaited<ReturnType<typeof planIdP>> {
    const entry = {
      name: "test-idp",
      request: {
        workspaceId: "test-workspace",
        namespaceName: "test-idp",
        userAuthPolicy: {
          enableMfa: true,
          allowedReturnOrigins: [...opts.origins],
        },
      },
      metaRequest: { trn: "", labels: {} },
    };
    return {
      changeSet: {
        service: {
          creates: opts.op === "create" ? [entry] : [],
          updates: opts.op === "update" ? [entry] : [],
          unchanged: [],
          deletes: [],
          title: "IdP Services",
          isEmpty: () => false,
          print: () => {},
        },
        client: {
          creates: [],
          updates: [],
          deletes: [],
          title: "IdP Clients",
          isEmpty: () => true,
          print: () => {},
        },
      },
      conflicts: [],
      unmanaged: [],
      resourceOwners: new Set<string>(),
    } as unknown as Awaited<ReturnType<typeof planIdP>>;
  }

  function createClient(
    getStaticWebsite: OperatorClientMocks<"getStaticWebsite">["getStaticWebsite"] = {
      staticwebsite: { url: "https://my-site.example.com" },
    },
  ) {
    return mockOperatorClient({
      createIdPService: {},
      updateIdPService: {},
      setMetadata: {},
      getMetadata: { metadata: { labels: {} } },
      getStaticWebsite,
    });
  }

  test("resolves :url placeholder before createIdPService", async () => {
    const client = createClient();
    await applyIdP(
      client,
      createPlanResult({ op: "create", origins: ["my-site:url", "https://other.example.com"] }),
      "create-update",
    );

    expect(client.getStaticWebsite).toHaveBeenCalledWith({
      workspaceId: "test-workspace",
      name: "my-site",
    });
    expect(client.createIdPService).toHaveBeenCalledTimes(1);
    const req = client.createIdPService.mock.calls[0]![0];
    expect(req.userAuthPolicy?.allowedReturnOrigins).toEqual([
      "https://my-site.example.com",
      "https://other.example.com",
    ]);
  });

  test("resolves :url placeholder before updateIdPService", async () => {
    const client = createClient();
    await applyIdP(
      client,
      createPlanResult({ op: "update", origins: ["my-site:url"] }),
      "create-update",
    );

    expect(client.updateIdPService).toHaveBeenCalledTimes(1);
    const req = client.updateIdPService.mock.calls[0]![0];
    expect(req.userAuthPolicy?.allowedReturnOrigins).toEqual(["https://my-site.example.com"]);
  });

  test("skips static-website lookup when allowedReturnOrigins has no placeholder", async () => {
    const client = createClient();
    await applyIdP(
      client,
      createPlanResult({ op: "create", origins: ["https://app.example.com"] }),
      "create-update",
    );

    expect(client.getStaticWebsite).not.toHaveBeenCalled();
    const req = client.createIdPService.mock.calls[0]![0];
    expect(req.userAuthPolicy?.allowedReturnOrigins).toEqual(["https://app.example.com"]);
  });

  test("fails fast when a placeholder cannot be resolved (NotFound)", async () => {
    const client = createClient(() => Promise.reject(new ConnectError("not found", Code.NotFound)));

    await expect(
      applyIdP(
        client,
        createPlanResult({ op: "create", origins: ["missing-site:url"] }),
        "create-update",
      ),
    ).rejects.toThrow(/1 of 1 entries could not be resolved/);
    expect(client.createIdPService).not.toHaveBeenCalled();
  });

  test("fails fast when a placeholder resolves to a website without URL", async () => {
    const client = createClient({ staticwebsite: { url: "" } });

    await expect(
      applyIdP(
        client,
        createPlanResult({
          op: "update",
          origins: ["unassigned-site:url", "https://other.example.com"],
        }),
        "create-update",
      ),
    ).rejects.toThrow(/1 of 2 entries could not be resolved/);
    expect(client.updateIdPService).not.toHaveBeenCalled();
  });
});

describe("applyIdP client updates forced by the SDK version", () => {
  function createPlanResult(): Awaited<ReturnType<typeof planIdP>> {
    return {
      changeSet: {
        service: {
          creates: [],
          updates: [],
          unchanged: [],
          deletes: [],
          title: "IdP Services",
          isEmpty: () => true,
          print: () => {},
        },
        client: {
          creates: [],
          updates: [
            {
              name: "test-client",
              workspaceId: "test-workspace",
              namespaceName: "test-idp",
              forcedBySdkVersion: true,
            },
          ],
          deletes: [],
          title: "IdP Clients",
          isEmpty: () => false,
          print: () => {},
        },
      },
      conflicts: [],
      unmanaged: [],
      resourceOwners: new Set<string>(),
    } as unknown as Awaited<ReturnType<typeof planIdP>>;
  }

  interface CreateClientOptions {
    vaultExists: boolean;
    secretExists?: boolean;
  }

  function createClient(opts: CreateClientOptions) {
    return mockOperatorClient({
      getIdPClient: { client: { clientSecret: "secret-from-get" } },
      getSecretManagerVault: async () =>
        opts.vaultExists ? {} : Promise.reject(new ConnectError("not found", Code.NotFound)),
      listSecretManagerSecrets: {
        secrets: opts.secretExists ? [{ name: "client-secret-test-idp-test-client" }] : [],
        nextPageToken: "",
      },
      createSecretManagerVault: {},
      createSecretManagerSecret: {},
    });
  }

  test("creates the missing secret from the value returned by getIdPClient", async () => {
    const client = createClient({ vaultExists: false });

    await applyIdP(client, createPlanResult(), "create-update");

    expect(client.getIdPClient).toHaveBeenCalledWith({
      workspaceId: "test-workspace",
      namespaceName: "test-idp",
      name: "test-client",
    });
    expect(client.createSecretManagerVault).toHaveBeenCalledTimes(1);
    expect(client.createSecretManagerSecret).toHaveBeenCalledWith(
      expect.objectContaining({ secretmanagerSecretValue: "secret-from-get" }),
    );
  });

  test("registers the secret returned by getIdPClient for log masking", async () => {
    using registerSecretSpy = vi.spyOn(logger, "registerSecret").mockImplementation(() => {});
    const client = createClient({ vaultExists: false });

    await applyIdP(client, createPlanResult(), "create-update");

    expect(registerSecretSpy).toHaveBeenCalledWith("secret-from-get");
  });

  test.each([
    { name: "Internal", code: Code.Internal, message: "boom" },
    {
      name: "InvalidArgument",
      code: Code.InvalidArgument,
      message: "name: does not match regex pattern",
    },
  ])("fails the deploy when getIdPClient fails with $name", async ({ code, message }) => {
    const client = createClient({ vaultExists: false });
    client.getIdPClient.mockRejectedValue(new ConnectError(message, code));

    await expect(applyIdP(client, createPlanResult(), "create-update")).rejects.toThrow(message);
  });

  test("does not call getIdPClient or create anything when the vault already holds the secret", async () => {
    const client = createClient({ vaultExists: true, secretExists: true });

    await applyIdP(client, createPlanResult(), "create-update");

    expect(client.getIdPClient).not.toHaveBeenCalled();
    expect(client.createSecretManagerVault).not.toHaveBeenCalled();
    expect(client.createSecretManagerSecret).not.toHaveBeenCalled();
  });

  test("creates only the secret when the vault exists without it", async () => {
    const client = createClient({ vaultExists: true, secretExists: false });

    await applyIdP(client, createPlanResult(), "create-update");

    expect(client.createSecretManagerVault).not.toHaveBeenCalled();
    expect(client.createSecretManagerSecret).toHaveBeenCalledWith({
      workspaceId: "test-workspace",
      secretmanagerVaultName: "idp-test-idp-test-client",
      secretmanagerSecretName: "client-secret-test-idp-test-client",
      secretmanagerSecretValue: "secret-from-get",
    });
  });
});

describe("IdP client vault after a deploy that stopped half-way", () => {
  const workspaceId = "test-workspace";
  const namespaceName = "idp-a";
  const clientName = "web";
  const vaultName = idpClientVaultName(namespaceName, clientName);
  const secretName = idpClientSecretName(namespaceName, clientName);

  const notFound = (what: string) => new ConnectError(`${what} not found`, Code.NotFound);

  // A workspace that keeps the IdP clients, vaults, and secrets a deploy creates.
  function fakeWorkspace() {
    const services = new Map<string, Record<string, unknown>>();
    const clientSecrets = new Map<string, string>();
    const vaults = new Map<string, Map<string, string>>();
    let issued = 0;
    const client = mockOperatorClient({
      listIdPServices: async () => ({
        idpServices: [...services].map(([name, stored]) => ({ ...stored, namespace: { name } })),
        nextPageToken: "",
      }),
      createIdPService: async (request) => {
        const { workspaceId: _workspaceId, namespaceName: name, ...stored } = request;
        services.set(name ?? "", stored);
        return {};
      },
      updateIdPService: {},
      listIdPClients: async () => ({
        clients: [...clientSecrets.keys()].map((name) => ({ name, clientId: `${name}-id` })),
        nextPageToken: "",
      }),
      createIdPClient: async (request) => {
        const name = request.client?.name ?? "";
        if (clientSecrets.has(name)) {
          throw new ConnectError("idp client already exists", Code.AlreadyExists);
        }
        issued += 1;
        clientSecrets.set(name, `client-secret-${issued}`);
        return { client: { name, clientSecret: `client-secret-${issued}` } };
      },
      getIdPClient: async (request) => {
        const clientSecret = clientSecrets.get(request.name ?? "");
        if (clientSecret === undefined) throw notFound("idp client");
        return { client: { name: request.name ?? "", clientSecret } };
      },
      deleteIdPClient: async (request) => {
        if (!clientSecrets.delete(request.name ?? "")) throw notFound("idp client");
        return {};
      },
      getSecretManagerVault: async (request) => {
        if (!vaults.has(request.secretmanagerVaultName ?? "")) throw notFound("vault");
        return { vault: { name: request.secretmanagerVaultName ?? "" } };
      },
      listSecretManagerSecrets: async (request) => {
        const secrets = vaults.get(request.secretmanagerVaultName ?? "");
        if (!secrets) throw notFound("vault");
        return { secrets: [...secrets.keys()].map((name) => ({ name })), nextPageToken: "" };
      },
      createSecretManagerVault: async (request) => {
        vaults.set(request.secretmanagerVaultName ?? "", new Map());
        return {};
      },
      createSecretManagerSecret: async (request) => {
        const secrets = vaults.get(request.secretmanagerVaultName ?? "");
        if (!secrets) throw notFound("vault");
        secrets.set(request.secretmanagerSecretName ?? "", request.secretmanagerSecretValue ?? "");
        return {};
      },
      deleteSecretManagerVault: async (request) => {
        if (!vaults.delete(request.secretmanagerVaultName ?? "")) throw notFound("vault");
        return {};
      },
      getMetadata: { metadata: { labels: {} } },
      setMetadata: {},
    });

    async function deploy(clients: string[]) {
      const application = {
        name: "test-app",
        staticWebsiteServices: [],
        idpServices: [
          {
            name: namespaceName,
            userAuthPolicy: { allowedEmailDomains: ["*"] },
            publishEvents: false,
            clients,
          },
        ],
      } as unknown as Application;
      const context: PlanContext = {
        client,
        workspaceId,
        application,
        applications: [],
        owner: applicationOwner(application),
        forRemoval: false,
        config: { path: "/test/tailor.config.ts" },
      };
      const plan = await planIdP(context);
      await applyIdP(client, plan, "create-update");
      await applyIdP(client, plan, "delete-resources");
      await applyIdP(client, plan, "delete-services");
    }

    return { client, deploy, clientSecrets, vaults };
  }

  test.each(["createSecretManagerVault", "createSecretManagerSecret"] as const)(
    "stores the client's secret on the next deploy when %s failed",
    async (method) => {
      using _logger = silenceLogger("warn");
      const workspace = fakeWorkspace();
      workspace.client[method].mockRejectedValueOnce(new ConnectError("boom", Code.Internal));
      await expect(workspace.deploy([clientName])).rejects.toThrow("boom");
      expect(workspace.clientSecrets.has(clientName)).toBe(true);

      await workspace.deploy([clientName]);

      expect(workspace.vaults.get(vaultName)?.get(secretName)).toBe(
        workspace.clientSecrets.get(clientName),
      );
    },
  );

  test("stores the client's secret on the next deploy when the answer of createIdPClient was lost", async () => {
    using _logger = silenceLogger("warn");
    const workspace = fakeWorkspace();
    workspace.client.createIdPClient.mockImplementationOnce(async (request) => {
      workspace.clientSecrets.set(request.client?.name ?? "", "client-secret-lost");
      throw new ConnectError("idp client already exists", Code.AlreadyExists);
    });
    await expect(workspace.deploy([clientName])).rejects.toThrow("already exists");

    await workspace.deploy([clientName]);

    expect(workspace.vaults.get(vaultName)?.get(secretName)).toBe("client-secret-lost");
  });

  test("deletes a removed client and its vault on the next deploy when deleting the vault failed", async () => {
    using _logger = silenceLogger("warn");
    const workspace = fakeWorkspace();
    await workspace.deploy([clientName]);
    workspace.client.deleteSecretManagerVault.mockRejectedValueOnce(
      new ConnectError("boom", Code.Internal),
    );
    await expect(workspace.deploy([])).rejects.toThrow("boom");

    await workspace.deploy([]);

    expect(workspace.clientSecrets.has(clientName)).toBe(false);
    expect(workspace.vaults.has(vaultName)).toBe(false);
  });
});
