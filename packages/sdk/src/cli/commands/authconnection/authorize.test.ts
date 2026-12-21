import { EventEmitter } from "node:events";
import * as http from "node:http";
import * as net from "node:net";
import { runCommand } from "@politty/zod";
import { aroundEach, describe, expect, test, vi } from "vitest";
import { captureStdout } from "#/cli/test-helpers/capture-output";
import { fakeCliDeps, type FakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest, testWorkspaceId } from "#/cli/test-helpers/platform-login";
import { logger } from "#/cli/ui/logger";
import { authorizeAuthConnectionCommand } from "./authorize";

const fetchMock = vi.fn();
const openMock = vi.hoisted(() => vi.fn());

vi.mock("open", () => ({ default: openMock }));

const providerUrl = "https://idp.example.com";
const discoveryUrl = `${providerUrl}/.well-known/openid-configuration`;

let deps: FakeCliDeps;

aroundEach(async (runTest) => {
  vi.stubGlobal("fetch", fetchMock);
  platformLoginForTest({
    workspaceId: testWorkspaceId,
    profiles: { dev: { workspaceId: testWorkspaceId }, dev$1: { workspaceId: testWorkspaceId } },
  });
  deps = fakeCliDeps();
  mockOAuth2Connection("");

  try {
    await runTest();
  } finally {
    vi.unstubAllGlobals();
  }
});

type CallbackResponse = { status: number; contentType: string | undefined; body: string };

function getCallback(path: string): Promise<CallbackResponse> {
  return new Promise((resolve, reject) => {
    http
      .get(`http://localhost:8080${path}`, { agent: false }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (body += chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, contentType: res.headers["content-type"], body }),
        );
      })
      .on("error", reject);
  });
}

function mockOAuth2Connection(authUrl = "https://idp.example.com/authorize") {
  const client = mockOperatorClient({
    listAuthConnections: {
      connections: [
        {
          name: "my-connection",
          config: {
            case: "oauth2",
            value: {
              providerUrl,
              clientId: "client-id",
              authUrl,
            },
          },
        },
      ],
      nextPageToken: "",
    },
    exchangeAuthConnectionAuthorizationCode: {},
  });
  deps.initOperatorClient.mockResolvedValue(client);
  return client;
}

describe("authconnection authorize", () => {
  test("reports an OIDC discovery connection failure as a normal command error", async () => {
    const fetchError = new TypeError("fetch failed");
    fetchMock.mockRejectedValue(fetchError);

    const result = await runCommand(authorizeAuthConnectionCommand, ["--name", "my-connection"], {
      deps,
    });

    expect(result.success).toBe(false);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledWith(discoveryUrl);
    const error = (result as { error?: Error }).error;
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(TypeError);
    expect(error?.message).toBe(
      `Failed to fetch OIDC discovery from ${discoveryUrl}: fetch failed`,
    );
    expect(error?.cause).toBe(fetchError);
  });

  test.each([
    [["--port="]],
    [["--port"]],
    [["--port", "0"]],
    [["--port", "65536"]],
    [["--port", "1.5"]],
  ])("rejects %j as an invalid argument before any request", async (port) => {
    const client = mockOAuth2Connection();

    const result = await runCommand(
      authorizeAuthConnectionCommand,
      ["--name", "my-connection", "--no-browser", ...port],
      { deps },
    );

    expect(result.exitCode).toBe(2);
    expect((result as { error?: Error }).error?.message).toContain("port");
    expect(client.listAuthConnections).not.toHaveBeenCalled();
  });

  test("registers the returned authorization code before exchanging it and prints the result", async () => {
    const client = mockOAuth2Connection();
    using registerSecretSpy = vi.spyOn(logger, "registerSecret").mockImplementation(() => {});
    using _json = jsonMode();
    using stdout = captureStdout();
    openMock.mockImplementation(async (authorizeUrl: string) => {
      const state = new URL(authorizeUrl).searchParams.get("state");
      // Uses node:http directly (not the globally stubbed `fetch`, which is reserved
      // for mocking the OIDC discovery request in other tests in this file).
      await new Promise<void>((resolve, reject) => {
        http
          .get(
            `http://localhost:8080/callback?code=test-authorization-code&state=${state}`,
            (res) => {
              res.resume();
              res.on("end", resolve);
            },
          )
          .on("error", reject);
      });
    });

    const result = await runCommand(authorizeAuthConnectionCommand, ["--name", "my-connection"], {
      deps,
    });

    expect(result.success).toBe(true);
    expect(registerSecretSpy).toHaveBeenCalledWith("test-authorization-code");
    const registerOrder = registerSecretSpy.mock.invocationCallOrder[0];
    const exchangeOrder =
      client.exchangeAuthConnectionAuthorizationCode.mock.invocationCallOrder[0];
    expect(registerOrder).toBeDefined();
    expect(exchangeOrder).toBeDefined();
    expect(registerOrder).toBeLessThan(exchangeOrder as number);
    expect(client.exchangeAuthConnectionAuthorizationCode).toHaveBeenCalledWith({
      workspaceId: testWorkspaceId,
      connectionName: "my-connection",
      authorizationCode: "test-authorization-code",
      redirectUri: "http://localhost:8080/callback",
    });
    expect(JSON.parse(stdout.output)).toEqual({
      changed: true,
      workspaceId: testWorkspaceId,
      name: "my-connection",
    });
  });

  test("returns an HTML page telling the user to close the tab after a successful authorization", async () => {
    mockOAuth2Connection();
    let pending: Promise<CallbackResponse> | undefined;
    openMock.mockImplementation(async (authorizeUrl: string) => {
      const state = new URL(authorizeUrl).searchParams.get("state");
      pending = getCallback(`/callback?code=c&state=${state}`);
      await pending;
    });

    const result = await runCommand(authorizeAuthConnectionCommand, ["--name", "my-connection"], {
      deps,
    });
    const response = await pending;

    expect(result.success).toBe(true);
    expect(response?.status).toBe(200);
    expect(response?.contentType).toContain("text/html");
    expect(response?.body).toContain("Authorization successful");
    expect(response?.body).toContain("close this tab");
    expect(response?.body).toContain("window.close()");
  });

  test("returns an escaped HTML failure page with 400 when the provider reports an error, and warns when the browser launcher failed", async () => {
    mockOAuth2Connection();
    using warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    let pending: Promise<CallbackResponse> | undefined;
    openMock.mockImplementation(async () => {
      pending = getCallback(`/callback?error=${encodeURIComponent("<script>x</script>")}`);
      return Object.assign(new EventEmitter(), { exitCode: 1 });
    });

    const result = await runCommand(authorizeAuthConnectionCommand, ["--name", "my-connection"], {
      deps,
    });
    const response = await pending;

    expect(result.success).toBe(false);
    expect(response?.status).toBe(400);
    expect(response?.contentType).toContain("text/html");
    expect(response?.body).toContain("Authorization failed");
    expect(response?.body).toContain("&lt;script&gt;x&lt;/script&gt;");
    expect(response?.body).not.toContain("<script>x");
    expect(warn).toHaveBeenCalledWith(
      "Failed to open browser automatically. Please open the URL above manually.",
    );
  });

  test("does not expose internal error messages on the failure page", async () => {
    const client = mockOAuth2Connection();
    client.exchangeAuthConnectionAuthorizationCode.mockRejectedValue(
      new Error("secret-internal-detail"),
    );
    let pending: Promise<CallbackResponse> | undefined;
    openMock.mockImplementation(async (authorizeUrl: string) => {
      const state = new URL(authorizeUrl).searchParams.get("state");
      pending = getCallback(`/callback?code=c&state=${state}`);
      await pending;
    });

    const result = await runCommand(authorizeAuthConnectionCommand, ["--name", "my-connection"], {
      deps,
    });
    const response = await pending;

    expect(result.success).toBe(false);
    expect(response?.body).toContain("Authorization failed");
    expect(response?.body).not.toContain("secret-internal-detail");
  });

  test("names the run's profile and workspace in the Console fallback when the callback port is taken", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ authorization_endpoint: `${providerUrl}/authorize` }),
    });
    const blocker = net.createServer();
    await new Promise<void>((resolve, reject) => {
      blocker.once("error", reject);
      blocker.listen(0, resolve);
    });
    const { port } = blocker.address() as net.AddressInfo;
    using warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);

    try {
      const result = await runCommand(
        authorizeAuthConnectionCommand,
        [
          "--name",
          "my-connection",
          "--port",
          String(port),
          "--profile",
          "dev",
          "--workspace-id",
          testWorkspaceId,
        ],
        { deps },
      );

      expect(result.success).toBe(false);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(
          `tailor authconnection open --workspace-id=${testWorkspaceId} --profile=dev`,
        ),
      );
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  test("names a PowerShell and a cmd.exe Console fallback when the Windows shells quote the profile differently", async () => {
    using _platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ authorization_endpoint: `${providerUrl}/authorize` }),
    });
    const blocker = net.createServer();
    await new Promise<void>((resolve, reject) => {
      blocker.once("error", reject);
      blocker.listen(0, resolve);
    });
    const { port } = blocker.address() as net.AddressInfo;
    using warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);

    try {
      const result = await runCommand(
        authorizeAuthConnectionCommand,
        [
          "--name",
          "my-connection",
          "--port",
          String(port),
          "--profile",
          "dev$1",
          "--workspace-id",
          testWorkspaceId,
        ],
        { deps },
      );

      expect(result.success).toBe(false);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(
          `instead:\n  \`tailor authconnection open --workspace-id=${testWorkspaceId} '--profile=dev$1'\` in PowerShell or \`tailor authconnection open --workspace-id=${testWorkspaceId} "--profile=dev$1"\` in cmd.exe`,
        ),
      );
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });
});
