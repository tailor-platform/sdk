import * as fs from "node:fs";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError } from "@connectrpc/connect";
import { runCommand } from "@politty/zod";
import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import { Subgraph_ServiceType } from "@tailor-platform/tailor-proto/application_resource_pb";
import * as path from "pathe";
import { aroundEach, describe, expect, test, vi } from "vitest";
import { loadConfigFile } from "#/cli/config/config-loader";
import { collectWarnings } from "#/cli/errors/warnings";
import { captureStdout } from "#/cli/test-helpers/capture-output";
import { fakeCliDeps, type FakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest, testWorkspaceId } from "#/cli/test-helpers/platform-login";
import { silenceLogger } from "#/cli/test-helpers/silence-logger";
import { brandedDefault } from "#/cli/test-helpers/workspace-config";
import { logger } from "#/cli/ui/logger";
import { showCommand, showWith } from "./show";
import type * as ConfigLoader from "#/cli/config/config-loader";
import type { MessageInitShape } from "@bufbuild/protobuf";
import type { ApplicationSchema } from "@tailor-platform/tailor-proto/application_resource_pb";

vi.mock(import("#/cli/config/config-loader"), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, loadConfigFile: vi.fn(actual.loadConfigFile) };
});

function mockConfig(config: Record<string, unknown>) {
  vi.mocked(loadConfigFile).mockResolvedValue({
    kind: "config",
    config: { name: "my-app", ...config },
    plugins: [],
  } as unknown as Awaited<ReturnType<typeof loadConfigFile>>);
}

describe("show", () => {
  let client: ReturnType<typeof createClient>;
  let deps: FakeCliDeps;

  const application = {
    name: "my-app",
    domain: "my-app.example.com",
    url: "https://my-app.example.com",
    authNamespace: "my-auth",
    subgraphs: [],
    cors: [],
    allowedIpAddresses: [],
    disableIntrospection: false,
    createTime: timestampFromDate(new Date("2026-01-01T00:00:00Z")),
    updateTime: timestampFromDate(new Date("2026-02-01T00:00:00Z")),
  } satisfies MessageInitShape<typeof ApplicationSchema>;

  function createClient() {
    return mockOperatorClient({
      getWorkspace: {
        workspace: { name: "my-workspace", region: "us" },
      },
      getApplication: { application },
      getAIGateway: {},
      getStaticWebsite: {},
      listAuthOAuth2Clients: {},
    });
  }

  aroundEach(async (runTest) => {
    platformLoginForTest({
      workspaceId: testWorkspaceId,
      profiles: { dev: { workspaceId: testWorkspaceId } },
    });
    mockConfig({ aiGateways: [{ name: "gateway-a" }, { name: "gateway-b" }] });

    client = createClient();
    deps = fakeCliDeps({ client });
    await runTest();
  });

  test.each([
    { args: [], configPath: undefined },
    { args: ["--config", "apps/shop/tailor.config.ts"], configPath: "apps/shop/tailor.config.ts" },
  ])("loads the config the command was given ($args)", async ({ args, configPath }) => {
    vi.stubEnv("TAILOR_CONFIG_PATH", undefined);
    using _logger = silenceLogger("out");
    client.getAIGateway.mockRejectedValue(new ConnectError("not found", Code.NotFound));

    try {
      const result = await runCommand(showCommand, args, { deps });
      expect(result.error).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }

    expect(loadConfigFile).toHaveBeenCalledWith(configPath);
  });

  test("includes the URL of every configured AI Gateway", async () => {
    client.getAIGateway.mockImplementation((request) =>
      Promise.resolve({
        aigateway: {
          name: request.aigatewayName,
          url: `https://${request.aigatewayName ?? ""}.example.com`,
        },
      }),
    );

    const info = await showWith(deps);

    expect(info.aiGateways).toEqual([
      { name: "gateway-a", url: "https://gateway-a.example.com" },
      { name: "gateway-b", url: "https://gateway-b.example.com" },
    ]);
    expect(client.getAIGateway).toHaveBeenCalledWith({
      workspaceId: testWorkspaceId,
      aigatewayName: "gateway-a",
    });
    expect(client.getAIGateway).toHaveBeenCalledWith({
      workspaceId: testWorkspaceId,
      aigatewayName: "gateway-b",
    });
    expect(client.getAIGateway).toHaveBeenCalledTimes(2);
  });

  test("omits AI Gateways that have not been deployed yet", async () => {
    vi.when(client.getAIGateway, {
      onUnmatched: () => Promise.reject(new ConnectError("not found", Code.NotFound)),
    })
      .calledWith(expect.objectContaining({ aigatewayName: "gateway-a" }))
      .thenResolve({ aigateway: { name: "gateway-a", url: "https://gateway-a.example.com" } });

    const info = await showWith(deps);

    expect(info.aiGateways).toEqual([{ name: "gateway-a", url: "https://gateway-a.example.com" }]);
    expect(client.getAIGateway).toHaveBeenCalledWith({
      workspaceId: testWorkspaceId,
      aigatewayName: "gateway-a",
    });
    expect(client.getAIGateway).toHaveBeenCalledWith({
      workspaceId: testWorkspaceId,
      aigatewayName: "gateway-b",
    });
    expect(client.getAIGateway).toHaveBeenCalledTimes(2);
  });

  test("de-duplicates AI Gateway names before fetching", async () => {
    mockConfig({ aiGateways: [{ name: "gateway-a" }, { name: "gateway-a" }] });
    client.getAIGateway.mockResolvedValue({
      aigateway: { name: "gateway-a", url: "https://gateway-a.example.com" },
    });

    const info = await showWith(deps);

    expect(info.aiGateways).toEqual([{ name: "gateway-a", url: "https://gateway-a.example.com" }]);
    expect(client.getAIGateway).toHaveBeenCalledTimes(1);
  });

  test("returns an empty array when no AI Gateway is configured", async () => {
    mockConfig({});

    const info = await showWith(deps);

    expect(info.aiGateways).toEqual([]);
    expect(client.getAIGateway).not.toHaveBeenCalled();
  });

  test("returns empty static websites and OAuth2 clients when none are configured", async () => {
    mockConfig({});

    const info = await showWith(deps);

    expect(info.staticWebsites).toEqual([]);
    expect(info.oauth2Clients).toEqual([]);
    expect(client.getStaticWebsite).not.toHaveBeenCalled();
    expect(client.listAuthOAuth2Clients).not.toHaveBeenCalled();
  });

  describe("static websites", () => {
    test("includes the URL and description of every configured static website", async () => {
      mockConfig({ staticWebsites: [{ name: "site-a" }, { name: "site-b" }] });
      client.getStaticWebsite.mockImplementation((request) =>
        Promise.resolve({
          staticwebsite: {
            name: request.name,
            url: `https://${request.name ?? ""}.example.com`,
            description: `${request.name ?? ""} frontend`,
            allowedIpAddresses: ["10.0.0.0/8"],
          },
        }),
      );

      const info = await showWith(deps);

      expect(info.staticWebsites).toEqual([
        { name: "site-a", url: "https://site-a.example.com", description: "site-a frontend" },
        { name: "site-b", url: "https://site-b.example.com", description: "site-b frontend" },
      ]);
      expect(client.getStaticWebsite).toHaveBeenCalledWith({
        workspaceId: testWorkspaceId,
        name: "site-a",
      });
      expect(client.getStaticWebsite).toHaveBeenCalledWith({
        workspaceId: testWorkspaceId,
        name: "site-b",
      });
      expect(client.getStaticWebsite).toHaveBeenCalledTimes(2);
    });

    test("omits static websites that have not been deployed yet", async () => {
      mockConfig({ staticWebsites: [{ name: "site-a" }, { name: "site-b" }] });
      vi.when(client.getStaticWebsite, {
        onUnmatched: () => Promise.reject(new ConnectError("not found", Code.NotFound)),
      })
        .calledWith(expect.objectContaining({ name: "site-a" }))
        .thenResolve({
          staticwebsite: {
            name: "site-a",
            url: "https://site-a.example.com",
            description: "",
            allowedIpAddresses: [],
          },
        });

      const info = await showWith(deps);

      expect(info.staticWebsites).toEqual([
        { name: "site-a", url: "https://site-a.example.com", description: "" },
      ]);
      expect(client.getStaticWebsite).toHaveBeenCalledTimes(2);
    });

    test("de-duplicates static website names before fetching", async () => {
      mockConfig({ staticWebsites: [{ name: "site-a" }, { name: "site-a" }] });
      client.getStaticWebsite.mockResolvedValue({
        staticwebsite: {
          name: "site-a",
          url: "https://site-a.example.com",
          description: "",
          allowedIpAddresses: [],
        },
      });

      const info = await showWith(deps);

      expect(info.staticWebsites).toEqual([
        { name: "site-a", url: "https://site-a.example.com", description: "" },
      ]);
      expect(client.getStaticWebsite).toHaveBeenCalledTimes(1);
    });

    test("fails when a static website cannot be read", async () => {
      mockConfig({ staticWebsites: [{ name: "site-a" }] });
      client.getStaticWebsite.mockRejectedValue(
        new ConnectError("permission denied", Code.PermissionDenied),
      );

      await expect(showWith(deps)).rejects.toThrow("permission denied");
    });
  });

  describe("OAuth2 clients", () => {
    const oauth2Clients = {
      web: { redirectURIs: ["https://web.example.com"], grantTypes: ["authorization_code"] },
      mobile: { redirectURIs: ["myapp://callback"], grantTypes: ["authorization_code"] },
    };

    test("includes the client ID of every OAuth2 client configured in auth, in config order", async () => {
      mockConfig({ auth: { name: "local-auth", oauth2Clients } });
      client.listAuthOAuth2Clients.mockResolvedValue({
        oauth2Clients: [
          { name: "mobile", clientId: "mobile-id" },
          { name: "unmanaged", clientId: "unmanaged-id" },
          { name: "web", clientId: "web-id" },
        ],
        nextPageToken: "",
      });

      const info = await showWith(deps);

      expect(info.oauth2Clients).toEqual([
        { name: "web", clientId: "web-id" },
        { name: "mobile", clientId: "mobile-id" },
      ]);
      expect(client.listAuthOAuth2Clients).toHaveBeenCalledWith(
        expect.objectContaining({ workspaceId: testWorkspaceId, namespaceName: "my-auth" }),
      );
    });

    test("reads every page of OAuth2 clients", async () => {
      mockConfig({ auth: { name: "local-auth", oauth2Clients } });
      vi.when(client.listAuthOAuth2Clients)
        .calledWith(expect.objectContaining({ pageToken: "" }))
        .thenResolve({
          oauth2Clients: [{ name: "web", clientId: "web-id" }],
          nextPageToken: "page-2",
        })
        .calledWith(expect.objectContaining({ pageToken: "page-2" }))
        .thenResolve({
          oauth2Clients: [{ name: "mobile", clientId: "mobile-id" }],
          nextPageToken: "",
        });

      const info = await showWith(deps);

      expect(info.oauth2Clients).toEqual([
        { name: "web", clientId: "web-id" },
        { name: "mobile", clientId: "mobile-id" },
      ]);
      expect(client.listAuthOAuth2Clients).toHaveBeenCalledTimes(2);
    });

    test("omits OAuth2 clients that have not been deployed yet", async () => {
      mockConfig({ auth: { name: "local-auth", oauth2Clients } });
      client.listAuthOAuth2Clients.mockResolvedValue({
        oauth2Clients: [{ name: "web", clientId: "web-id" }],
        nextPageToken: "",
      });

      const info = await showWith(deps);

      expect(info.oauth2Clients).toEqual([{ name: "web", clientId: "web-id" }]);
    });

    test("returns no OAuth2 clients when the deployed application has no auth namespace", async () => {
      mockConfig({ auth: { name: "local-auth", oauth2Clients } });
      client.getApplication.mockResolvedValue({
        application: { ...application, authNamespace: "" },
      });

      const info = await showWith(deps);

      expect(info.oauth2Clients).toEqual([]);
      expect(client.listAuthOAuth2Clients).not.toHaveBeenCalled();
    });

    test("returns no OAuth2 clients when the auth namespace is not found", async () => {
      mockConfig({ auth: { name: "local-auth", oauth2Clients } });
      client.listAuthOAuth2Clients.mockRejectedValue(new ConnectError("not found", Code.NotFound));

      const info = await showWith(deps);

      expect(info.oauth2Clients).toEqual([]);
      expect(client.listAuthOAuth2Clients).toHaveBeenCalledTimes(1);
    });

    test("returns no OAuth2 clients for an external auth", async () => {
      mockConfig({ auth: { name: "my-auth", external: true } });

      const info = await showWith(deps);

      expect(info.oauth2Clients).toEqual([]);
      expect(client.listAuthOAuth2Clients).not.toHaveBeenCalled();
    });

    test("returns no OAuth2 clients when auth declares none", async () => {
      mockConfig({ auth: { name: "local-auth" } });

      const info = await showWith(deps);

      expect(info.oauth2Clients).toEqual([]);
      expect(client.listAuthOAuth2Clients).not.toHaveBeenCalled();
    });

    test("warns and returns null OAuth2 clients when the credentials cannot list them", async () => {
      using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
      mockConfig({ auth: { name: "local-auth", oauth2Clients } });
      client.listAuthOAuth2Clients.mockRejectedValue(
        new ConnectError("permission denied", Code.PermissionDenied),
      );

      const { value: info, warnings } = await collectWarnings(() => showWith(deps));

      expect(info.oauth2Clients).toBeNull();
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('"my-auth"'));
      expect(warnings).toEqual([
        {
          type: "oauth2ClientsNotListed",
          message:
            'The current credentials cannot list OAuth2 clients in auth namespace "my-auth", so oauth2Clients is null.',
          context: { namespace: "my-auth" },
        },
      ]);
    });

    test("fails when listing OAuth2 clients fails for another reason", async () => {
      mockConfig({ auth: { name: "local-auth", oauth2Clients } });
      client.listAuthOAuth2Clients.mockRejectedValue(
        new ConnectError("unavailable", Code.Unavailable),
      );

      await expect(showWith(deps)).rejects.toThrow("unavailable");
    });
  });

  test("lists the subgraphs of the application", async () => {
    client.getApplication.mockResolvedValue({
      application: {
        ...application,
        subgraphs: [
          { serviceType: Subgraph_ServiceType.TAILORDB, serviceNamespace: "main-db" },
          { serviceType: Subgraph_ServiceType.AUTH, serviceNamespace: "my-auth" },
        ],
      },
    });

    const info = await showWith(deps);

    expect(info.subgraphs).toEqual([
      { type: "tailordb", namespace: "main-db" },
      { type: "auth", namespace: "my-auth" },
    ]);
  });

  test("names an unknown subgraph type unspecified", async () => {
    client.getApplication.mockResolvedValue({
      application: {
        ...application,
        subgraphs: [{ serviceType: 99 as Subgraph_ServiceType, serviceNamespace: "future" }],
      },
    });

    const info = await showWith(deps);

    expect(info.subgraphs).toEqual([{ type: "unspecified", namespace: "future" }]);
  });

  test("fails with one error when the application and an AI Gateway cannot be read", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      client.getApplication.mockRejectedValue(new ConnectError("unavailable", Code.Unavailable));
      client.getAIGateway.mockRejectedValue(new ConnectError("unavailable", Code.Unavailable));

      await expect(showWith(deps)).rejects.toThrow("unavailable");
      await new Promise((resolve) => setImmediate(resolve));

      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  test("rejects --app that is not the application of a defineConfig() config", async () => {
    const result = await runCommand(showCommand, ["--app", "other-app"], { deps });

    expect(result.error).toMatchObject({ code: "CONFIG_APP_NOT_FOUND" });
    expect(client.getApplication).not.toHaveBeenCalled();
  });

  describe("workspace config", () => {
    async function writeWorkspaceConfig(apps: string): Promise<string> {
      const dir = tempDirForTest("tailor-show-");
      const configPath = path.join(dir, "tailor.config.ts");
      fs.writeFileSync(
        configPath,
        brandedDefault(
          "workspace-config",
          `{
            db: { "customer-db": { files: [] }, "order-db": { files: [] } },
            auth: {
              "shop-auth": {
                name: "shop-auth",
                oauth2Clients: {
                  web: { redirectURIs: ["https://web.example.com"], grantTypes: ["authorization_code"] },
                },
              },
              "admin-auth": { name: "admin-auth" },
            },
            staticWebsites: [{ name: "shop-front" }],
            apps: ${apps},
          }`,
        ),
      );
      const actual = await vi.importActual<typeof ConfigLoader>("#/cli/config/config-loader");
      vi.mocked(loadConfigFile).mockImplementation(actual.loadConfigFile);
      return configPath;
    }

    const twoApps = `{
      shop: { db: ["customer-db", "order-db"], auth: "shop-auth" },
      backoffice: { db: ["customer-db"], auth: "admin-auth" },
    }`;

    interface ServeApplicationsOptions {
      undeployed?: string[];
    }

    function serveApplications(options: ServeApplicationsOptions = {}) {
      client.getApplication.mockImplementation((request) =>
        options.undeployed?.includes(request.applicationName ?? "")
          ? Promise.reject(new ConnectError("application not found", Code.NotFound))
          : Promise.resolve({
              application: {
                ...application,
                name: request.applicationName,
                url: `https://${request.applicationName ?? ""}.example.com`,
                authNamespace: request.applicationName === "shop" ? "shop-auth" : "admin-auth",
              },
            }),
      );
      client.getStaticWebsite.mockResolvedValue({
        staticwebsite: { name: "shop-front", url: "https://front.example.com", description: "" },
      });
      client.listAuthOAuth2Clients.mockResolvedValue({
        oauth2Clients: [{ name: "web", clientId: "web-id" }],
        nextPageToken: "",
      });
    }

    test("prints the workspace and every application without --app when the config defines several", async () => {
      const configPath = await writeWorkspaceConfig(twoApps);
      serveApplications();
      using stdout = captureStdout();
      using _json = jsonMode();

      const result = await runCommand(showCommand, ["--config", configPath], { deps });

      expect(result.error).toBeUndefined();
      const output = JSON.parse(stdout.output);
      expect(output).toEqual({
        workspaceId: testWorkspaceId,
        workspaceName: "my-workspace",
        workspaceRegion: "us",
        applications: [
          expect.objectContaining({
            name: "shop",
            url: "https://shop.example.com",
            auth: "shop-auth",
            aiGateways: [],
            staticWebsites: [
              { name: "shop-front", url: "https://front.example.com", description: "" },
            ],
            oauth2Clients: [{ name: "web", clientId: "web-id" }],
          }),
          expect.objectContaining({
            name: "backoffice",
            url: "https://backoffice.example.com",
            auth: "admin-auth",
            oauth2Clients: [],
          }),
        ],
      });
      expect(output.applications[0]).not.toHaveProperty("workspaceId");
    });

    test.each(["shop", "backoffice"])(
      "prints the application --app %s names as show does for one application",
      async (app) => {
        const configPath = await writeWorkspaceConfig(twoApps);
        serveApplications();

        const info = await showWith(deps, { configPath, app });

        expect(info).toEqual(
          expect.objectContaining({
            name: app,
            url: `https://${app}.example.com`,
            workspaceId: testWorkspaceId,
          }),
        );
        expect(client.getApplication).toHaveBeenCalledWith({
          workspaceId: testWorkspaceId,
          applicationName: app,
        });
        expect(client.getApplication).toHaveBeenCalledTimes(1);
      },
    );

    test("prints the only application of a config without --app", async () => {
      const configPath = await writeWorkspaceConfig(`{ shop: { db: ["customer-db"] } }`);
      serveApplications();

      const info = await showWith(deps, { configPath });

      expect(info).toEqual(expect.objectContaining({ name: "shop", workspaceId: testWorkspaceId }));
    });

    test("rejects --app that the config does not define, listing the applications it does", async () => {
      const configPath = await writeWorkspaceConfig(twoApps);

      const result = await runCommand(showCommand, ["--config", configPath, "--app", "admin"], {
        deps,
      });

      expect(result.error).toMatchObject({
        code: "CONFIG_APP_NOT_FOUND",
        suggestion: expect.stringContaining("shop, backoffice"),
      });
      expect(client.getApplication).not.toHaveBeenCalled();
    });

    test("lists the OAuth2 clients of an auth namespace once for the applications that share it", async () => {
      using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
      const configPath = await writeWorkspaceConfig(`{
        shop: { db: ["customer-db"], auth: "shop-auth" },
        storefront: { db: ["order-db"], auth: "shop-auth" },
      }`);
      serveApplications();
      client.getApplication.mockImplementation((request) =>
        Promise.resolve({
          application: {
            ...application,
            name: request.applicationName,
            authNamespace: "shop-auth",
          },
        }),
      );
      client.listAuthOAuth2Clients.mockRejectedValue(
        new ConnectError("permission denied", Code.PermissionDenied),
      );
      using _stdout = captureStdout();
      using _json = jsonMode();

      const result = await runCommand(showCommand, ["--config", configPath], { deps });

      expect(result.error).toBeUndefined();
      expect(client.listAuthOAuth2Clients).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledTimes(1);
    });

    test("prints the deployed applications and warns about one that is not deployed yet", async () => {
      using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
      using _log = vi.spyOn(logger, "log").mockImplementation(() => {});
      const configPath = await writeWorkspaceConfig(twoApps);
      serveApplications({ undeployed: ["backoffice"] });
      using stdout = captureStdout();
      using _json = jsonMode();

      const { value: result, warnings } = await collectWarnings(() =>
        runCommand(showCommand, ["--config", configPath, "--profile", "dev"], { deps }),
      );

      expect(result.error).toBeUndefined();
      const output = JSON.parse(stdout.output);
      expect(output.applications.map((app: { name: string }) => app.name)).toEqual(["shop"]);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnings).toEqual([
        {
          type: "applicationNotShown",
          message:
            'Skipped application "backoffice": it is not deployed yet, or the current credentials cannot read it.',
          suggestion: expect.stringMatching(
            new RegExp(
              `^To deploy it, run \`tailor deploy --workspace-id=${testWorkspaceId} --profile=dev --config=\\S+\`\\.$`,
            ),
          ),
          context: { application: "backoffice" },
        },
      ]);
    });

    test("warns about no application when the workspace cannot be read", async () => {
      using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
      const configPath = await writeWorkspaceConfig(twoApps);
      serveApplications({ undeployed: ["backoffice"] });
      client.getWorkspace.mockRejectedValue(new ConnectError("unavailable", Code.Unavailable));

      const result = await runCommand(showCommand, ["--config", configPath], { deps });

      expect(result.error).toMatchObject({ code: Code.Unavailable });
      expect(warnSpy).not.toHaveBeenCalled();
    });

    test("fails for --app naming an application that is not deployed yet", async () => {
      const configPath = await writeWorkspaceConfig(twoApps);
      serveApplications({ undeployed: ["backoffice"] });

      await expect(showWith(deps, { configPath, app: "backoffice" })).rejects.toMatchObject({
        code: Code.NotFound,
      });
    });

    test("show() requires app when the config defines several applications", async () => {
      const configPath = await writeWorkspaceConfig(twoApps);

      await expect(showWith(deps, { configPath })).rejects.toMatchObject({
        code: "CONFIG_APP_REQUIRED",
      });
      expect(client.getApplication).not.toHaveBeenCalled();
    });
  });
});
