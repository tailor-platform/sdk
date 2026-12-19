import { EventEmitter } from "node:events";
import { runCommand } from "@politty/zod";
import * as path from "pathe";
import { aroundEach, describe, expect, test, vi } from "vitest";
import { getErrorDiagnostics } from "#/cli/errors/error-diagnostics";
import { isCLIError } from "#/cli/errors/errors";
import { closeConnectionPool } from "#/cli/platform/client";
import { readPlatformConfig, writePlatformConfig } from "#/cli/platform/context";
import { resetKeyringState } from "#/cli/platform/token-store";
import { captureStdout } from "#/cli/test-helpers/capture-output";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { tempPlatformConfigDirForTest } from "#/cli/test-helpers/platform-config-dir";
import {
  type PlatformHttpRequest,
  type PlatformHttpRoute,
  platformHttpForTest,
  platformOAuth2Paths,
} from "#/cli/test-helpers/platform-http";
import { tailorArgv } from "#/cli/test-helpers/process-argv";
import { logger } from "#/cli/ui/logger";
import { loginCommand } from "./login";

type FailureTextResult = { error?: Error };

function failureText(result: FailureTextResult): string {
  const { error } = result;
  if (!isCLIError(error)) return error?.message ?? "";
  return [error.message, error.details, error.suggestion].filter(Boolean).join("\n");
}

const openMock = vi.hoisted(() => vi.fn());

vi.mock("open", () => ({
  default: openMock,
}));

// oxlint-disable-next-line local/no-platform-module-mock -- closeConnectionPool would close the process-wide HTTP pool
vi.mock("#/cli/platform/client", async (importOriginal) => ({
  ...(await importOriginal()),
  closeConnectionPool: vi.fn(),
}));

const tokenExpiresAt = "2099-01-01T00:00:00.000Z";
const tokenLifetimeSeconds = 3600;

type IssuedToken = { access_token: string; refresh_token?: string };

function tokenRoute(token: IssuedToken): Record<string, PlatformHttpRoute> {
  return {
    [`POST ${platformOAuth2Paths.token}`]: () =>
      Response.json({ token_type: "Bearer", expires_in: tokenLifetimeSeconds, ...token }),
  };
}

type UserInfo = { sub: string; email: string };

function browserLoginRoutes(userInfo: UserInfo): Record<string, PlatformHttpRoute> {
  return {
    ...tokenRoute({ access_token: "browser-token", refresh_token: "browser-refresh-token" }),
    "GET /auth/platform/userinfo": () => Response.json(userInfo),
  };
}

function requestLines(requests: PlatformHttpRequest[]): string[] {
  return requests.map(({ method, url }) => `${method} ${url.origin}${url.pathname}`);
}

function formParams(request: PlatformHttpRequest | undefined): Record<string, string> {
  return Object.fromEntries(new URLSearchParams(request?.body));
}

function callbackPath(authorizeUri: string): string {
  const state = new URL(authorizeUri).searchParams.get("state") ?? "";
  return `/callback?code=browser-code&state=${state}`;
}

type CallbackResponse = { status: number; contentType: string | null; body: string };

async function fetchCallbackResponse(path: string): Promise<CallbackResponse> {
  const res = await fetch(`http://localhost:8085${path}`, { headers: { connection: "close" } });
  return {
    status: res.status,
    contentType: res.headers.get("content-type"),
    body: await res.text(),
  };
}

const validUUID = "12345678-1234-4abc-8def-123456789012";

aroundEach(async (runTest) => {
  tempPlatformConfigDirForTest();
  await runTest();
});

describe("login --profile", () => {
  aroundEach(async (runTest) => {
    resetKeyringState();
    writePlatformConfig({
      version: 3,
      min_sdk_version: "2.0.0",
      users: {},
      profiles: {
        dev: {
          user: "u@example.com",
          workspace_id: validUUID,
          platform_url: "https://api.dev.tailor.tech",
        },
      },
      current_user: null,
    });
    vi.useFakeTimers({
      now: Date.parse(tokenExpiresAt) - tokenLifetimeSeconds * 1000,
      toFake: ["Date"],
    });
    try {
      await runTest();
    } finally {
      vi.useRealTimers();
    }
  });

  test("rejects a profile user mismatch with a profile update command", async () => {
    const requests = platformHttpForTest(tokenRoute({ access_token: "dev-token" }));

    const result = await runCommand(loginCommand, [
      "--profile",
      "dev",
      "--machine-user",
      "--client-id",
      "machine-client",
      "--client-secret",
      "secret",
    ]);

    expect(result.success).toBe(false);
    expect(requestLines(requests)).toEqual([
      `GET https://api.dev.tailor.tech${platformOAuth2Paths.discovery}`,
      "POST https://api.dev.tailor.tech/oauth2/platform/token",
    ]);
    expect(requests[1]?.headers.get("authorization")).toBe(
      `Basic ${btoa("machine-client:secret")}`,
    );
    expect(formParams(requests[1])).toEqual({ grant_type: "client_credentials" });
    expect(failureText(result)).toContain(
      'Profile "dev" is configured for "u@example.com", but login authenticated "machine-client".',
    );
    expect(failureText(result)).toContain("tailor profile update --user 'machine-client' -- 'dev'");
    expect(failureText(result)).toContain("Then retry the original machine-user login command.");
    expect(failureText(result)).not.toContain("tailor login --");

    const pfConfig = await readPlatformConfig();
    expect(pfConfig.profiles.dev?.user).toBe("u@example.com");
    expect(pfConfig.current_user).toBeNull();
    expect(pfConfig.users["https://api.dev.tailor.tech|machine-client"]).toMatchObject({
      storage: "keyring",
      token_expires_at: tokenExpiresAt,
    });
    expect(closeConnectionPool).toHaveBeenCalledTimes(1);
  });

  test("rejects a browser profile user mismatch with a profile update command", async () => {
    using _argv = tailorArgv(["login", "--profile", "dev", "-e", ".env"]);
    const requests = platformHttpForTest(
      browserLoginRoutes({ sub: "browser@example.com", email: "browser@example.com" }),
    );
    openMock.mockImplementation(async (authorizeUri: string) => {
      await fetch(`http://localhost:8085${callbackPath(authorizeUri)}`);
    });

    const result = await runCommand(loginCommand, ["--profile", "dev"]);

    expect(result.success).toBe(false);
    expect(requestLines(requests)).toEqual([
      `GET https://api.dev.tailor.tech${platformOAuth2Paths.discovery}`,
      "POST https://api.dev.tailor.tech/oauth2/platform/token",
      "GET https://api.dev.tailor.tech/auth/platform/userinfo",
    ]);
    expect(formParams(requests[1])).toEqual({
      grant_type: "authorization_code",
      code: "browser-code",
      redirect_uri: "http://localhost:8085/callback",
      code_verifier: expect.any(String),
      client_id: expect.any(String),
    });
    expect(requests[2]?.headers.get("authorization")).toBe("Bearer browser-token");
    expect(failureText(result)).toContain(
      'Profile "dev" is configured for "u@example.com", but login authenticated "browser@example.com".',
    );
    expect(failureText(result)).toContain(
      "tailor profile update --user 'browser@example.com' -- 'dev'",
    );
    expect(failureText(result)).toContain(
      `Then run:\n  tailor login --env-file=${path.resolve(".env")} --profile=dev`,
    );
    expect(failureText(result)).not.toContain(
      "Then retry the original machine-user login command.",
    );

    const pfConfig = await readPlatformConfig();
    expect(pfConfig.profiles.dev?.user).toBe("u@example.com");
    expect(pfConfig.current_user).toBeNull();
    expect(pfConfig.users["https://api.dev.tailor.tech|browser@example.com"]).toMatchObject({
      storage: "keyring",
      token_expires_at: tokenExpiresAt,
    });
    expect(closeConnectionPool).toHaveBeenCalledTimes(1);
  });

  test("returns an HTML page telling the user to close the tab after a successful browser login", async () => {
    platformHttpForTest(browserLoginRoutes({ sub: "browser-sub", email: "browser@example.com" }));
    let pending: Promise<CallbackResponse> | undefined;
    openMock.mockImplementation(async (authorizeUri: string) => {
      pending = fetchCallbackResponse(callbackPath(authorizeUri));
      await pending;
    });

    const result = await runCommand(loginCommand, []);
    const response = await pending;

    expect(result.success).toBe(true);
    expect(response?.status).toBe(200);
    expect(response?.contentType).toContain("text/html");
    expect(response?.body).toContain("Authentication successful");
    expect(response?.body).toContain("close this tab");
    expect(response?.body).toContain("window.close()");
  });

  test("returns an escaped HTML failure page with 401 when the browser user mismatches the profile", async () => {
    writePlatformConfig({
      version: 3,
      min_sdk_version: "2.0.0",
      users: {},
      profiles: {
        "<b>dev</b>": {
          user: "u@example.com",
          workspace_id: validUUID,
          platform_url: "https://api.dev.tailor.tech",
        },
      },
      current_user: null,
    });
    platformHttpForTest(
      browserLoginRoutes({ sub: "browser@example.com", email: "browser@example.com" }),
    );
    let pending: Promise<CallbackResponse> | undefined;
    openMock.mockImplementation(async (authorizeUri: string) => {
      pending = fetchCallbackResponse(callbackPath(authorizeUri));
      await pending;
    });

    const result = await runCommand(loginCommand, ["--profile", "<b>dev</b>"]);
    const response = await pending;

    expect(result.success).toBe(false);
    expect(response?.status).toBe(401);
    expect(response?.contentType).toContain("text/html");
    expect(response?.body).toContain("Authentication failed");
    expect(response?.body).toContain("&lt;b&gt;dev&lt;/b&gt;");
    expect(response?.body).not.toContain("<b>dev</b>");
  });

  test("shows the message of a CLIError on the failure page and warns when the browser launcher failed", async () => {
    platformHttpForTest();
    using warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    let pending: Promise<CallbackResponse> | undefined;
    openMock.mockImplementation(async () => {
      pending = fetchCallbackResponse("/other");
      return Object.assign(new EventEmitter(), { exitCode: 1 });
    });

    const result = await runCommand(loginCommand, []);
    const response = await pending;

    expect(result.success).toBe(false);
    expect(response?.status).toBe(401);
    expect(response?.body).toContain("Invalid callback URL");
    expect(warn).toHaveBeenCalledWith(
      "Failed to open browser automatically. Please open the URL above manually.",
    );
  });

  test("does not expose internal error messages on the failure page", async () => {
    platformHttpForTest({
      [`POST ${platformOAuth2Paths.token}`]: () =>
        Response.json(
          { error: "invalid_grant", error_description: "secret-internal-detail" },
          { status: 400 },
        ),
    });
    let pending: Promise<CallbackResponse> | undefined;
    openMock.mockImplementation(async (authorizeUri: string) => {
      pending = fetchCallbackResponse(callbackPath(authorizeUri));
      await pending;
    });

    const result = await runCommand(loginCommand, []);
    const body = (await pending)?.body ?? "";

    expect(result.success).toBe(false);
    expect(body).toContain("Authentication failed");
    expect(body).not.toContain("secret-internal-detail");
  });

  test("fails login when the authorization URL cannot be prepared", async () => {
    platformHttpForTest({
      [`GET ${platformOAuth2Paths.discovery}`]: () => {
        throw new TypeError("fetch failed");
      },
    });

    const result = await runCommand(loginCommand, ["--profile", "dev"]);

    expect(result.success).toBe(false);
    const error = (result as { error?: Error }).error;
    expect(error?.message).toContain("fetch failed");
    // A native error type would be classified as an SDK bug and crash-reported.
    expect(error).not.toBeInstanceOf(TypeError);
  });

  test("quotes dynamic profile update command arguments", async () => {
    writePlatformConfig({
      version: 3,
      min_sdk_version: "2.0.0",
      users: {},
      profiles: {
        "dev profile": {
          user: "u@example.com",
          workspace_id: validUUID,
          platform_url: "https://api.dev.tailor.tech",
        },
      },
      current_user: null,
    });
    platformHttpForTest(tokenRoute({ access_token: "dev-token" }));

    const result = await runCommand(loginCommand, [
      "--profile",
      "dev profile",
      "--machine-user",
      "--client-id",
      "machine client; echo nope",
      "--client-secret",
      "secret",
    ]);

    expect(result.success).toBe(false);
    expect(failureText(result)).toContain(
      "tailor profile update --user 'machine client; echo nope' -- 'dev profile'",
    );
    expect(failureText(result)).toContain("Then retry the original machine-user login command.");
  });

  test("terminates profile update flags before profile names that start with a dash", async () => {
    writePlatformConfig({
      version: 3,
      min_sdk_version: "2.0.0",
      users: {},
      profiles: {
        "-dev": {
          user: "u@example.com",
          workspace_id: validUUID,
          platform_url: "https://api.dev.tailor.tech",
        },
      },
      current_user: null,
    });
    platformHttpForTest(tokenRoute({ access_token: "dev-token" }));

    const result = await runCommand(loginCommand, [
      "--profile=-dev",
      "--machine-user",
      "--client-id",
      "machine-client",
      "--client-secret",
      "secret",
    ]);

    expect(result.success).toBe(false);
    expect(failureText(result)).toContain(
      "tailor profile update --user 'machine-client' -- '-dev'",
    );
    expect(failureText(result)).not.toContain(
      "tailor profile update '-dev' --user 'machine-client'",
    );
  });

  test("uses Windows-compatible recovery command arguments on Windows", async () => {
    platformHttpForTest(tokenRoute({ access_token: "dev-token" }));
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "win32" });

    try {
      const result = await runCommand(loginCommand, [
        "--profile",
        "dev",
        "--machine-user",
        "--client-id",
        "machine-client",
        "--client-secret",
        "secret",
      ]);

      expect(result.success).toBe(false);
      expect(failureText(result)).toContain("tailor profile update --user machine-client -- dev");
      expect(failureText(result)).toContain("Then retry the original machine-user login command.");
      expect(failureText(result)).not.toContain("tailor login --");
    } finally {
      if (platformDescriptor) {
        Object.defineProperty(process, "platform", platformDescriptor);
      }
    }
  });

  test("avoids copy-paste recovery commands for unsafe Windows arguments", async () => {
    writePlatformConfig({
      version: 3,
      min_sdk_version: "2.0.0",
      users: {},
      profiles: {
        "%USERNAME%": {
          user: "u@example.com",
          workspace_id: validUUID,
          platform_url: "https://api.dev.tailor.tech",
        },
      },
      current_user: null,
    });
    platformHttpForTest(tokenRoute({ access_token: "dev-token" }));
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "win32" });

    try {
      const result = await runCommand(loginCommand, [
        "--profile",
        "%USERNAME%",
        "--machine-user",
        "--client-id",
        "machine-client",
        "--client-secret",
        "secret",
      ]);

      expect(result.success).toBe(false);
      expect(failureText(result)).toContain(
        "tailor profile update --user <authenticated-user> -- <profile>",
      );
      expect(failureText(result)).toContain('profile = "%USERNAME%"');
      expect(failureText(result)).toContain('authenticated user = "machine-client"');
      expect(failureText(result)).not.toContain(
        "tailor profile update %USERNAME% --user machine-client",
      );
    } finally {
      if (platformDescriptor) {
        Object.defineProperty(process, "platform", platformDescriptor);
      }
    }
  });

  test("prints the machine user under JSON output", async () => {
    platformHttpForTest(tokenRoute({ access_token: "machine-token" }));
    using _json = jsonMode();
    using stdout = captureStdout();

    const result = await runCommand(loginCommand, [
      "--machine-user",
      "--client-id",
      "machine-client",
      "--client-secret",
      "secret",
    ]);

    expect(result.success).toBe(true);
    expect(JSON.parse(stdout.output)).toEqual({
      changed: true,
      user: "machine-client",
      email: null,
    });
  });

  test("names the client secret sources when it cannot prompt for the secret", async () => {
    const requests = platformHttpForTest();
    using _json = jsonMode();

    const result = await runCommand(loginCommand, [
      "--machine-user",
      "--client-id",
      "machine-client",
    ]);

    expect(result.success).toBe(false);
    expect(result.error?.name).toBe("CIPromptError");
    const suggestion = getErrorDiagnostics(result.error as Error).suggestion;
    expect(suggestion).toContain("TAILOR_PLATFORM_MACHINE_USER_CLIENT_SECRET");
    expect(suggestion).toContain("--client-secret");
    expect(requests).toEqual([]);
  });

  test("prints the browser user under JSON output", async () => {
    platformHttpForTest(browserLoginRoutes({ sub: "browser-sub", email: "browser@example.com" }));
    openMock.mockImplementation(async (authorizeUri: string) => {
      await fetch(`http://localhost:8085${callbackPath(authorizeUri)}`);
    });
    using _json = jsonMode();
    using stdout = captureStdout();

    const result = await runCommand(loginCommand, []);

    expect(result.success).toBe(true);
    expect(JSON.parse(stdout.output)).toEqual({
      changed: true,
      user: "browser-sub",
      email: "browser@example.com",
    });
  });

  test("keeps current user when machine-user login targets a non-default platform profile", async () => {
    writePlatformConfig({
      version: 3,
      min_sdk_version: "2.0.0",
      users: {
        "default@example.com": {
          storage: "file",
          access_token: "default-token",
          token_expires_at: "2099-01-01T00:00:00.000Z",
        },
      },
      profiles: {
        dev: {
          user: "machine-client",
          workspace_id: validUUID,
          platform_url: "https://api.dev.tailor.tech",
        },
      },
      current_user: "default@example.com",
    });
    platformHttpForTest(tokenRoute({ access_token: "dev-token" }));

    const result = await runCommand(loginCommand, [
      "--profile",
      "dev",
      "--machine-user",
      "--client-id",
      "machine-client",
      "--client-secret",
      "secret",
    ]);

    expect(result.success).toBe(true);
    const pfConfig = await readPlatformConfig();
    expect(pfConfig.current_user).toBe("default@example.com");
    expect(pfConfig.users["default@example.com"]).toMatchObject({
      access_token: "default-token",
    });
    expect(pfConfig.users["https://api.dev.tailor.tech|machine-client"]).toMatchObject({
      storage: "keyring",
      token_expires_at: tokenExpiresAt,
    });
  });

  describe("a user with the same email on the default platform and another platform", () => {
    const devUrl = "https://api.dev.tailor.tech";
    const devProfile = { user: "u@example.com", workspace_id: validUUID, platform_url: devUrl };

    function fileLogin(accessToken: string) {
      return {
        storage: "file" as const,
        access_token: accessToken,
        token_expires_at: "2099-01-01T00:00:00.000Z",
      };
    }

    function browserLogsInAs(sub: string) {
      platformHttpForTest(browserLoginRoutes({ sub, email: "u@example.com" }));
      openMock.mockImplementation(async (authorizeUri: string) => {
        await fetch(`http://localhost:8085${callbackPath(authorizeUri)}`);
      });
    }

    aroundEach(async (runTest) => {
      try {
        await runTest();
      } finally {
        vi.unstubAllEnvs();
      }
    });

    test("keeps the default-platform login and current user when a browser login targets a non-default platform profile", async () => {
      writePlatformConfig({
        version: 3,
        min_sdk_version: "2.0.0",
        users: { "u@example.com": fileLogin("default-token") },
        profiles: { dev: devProfile, default: { user: "u@example.com", workspace_id: validUUID } },
        current_user: "u@example.com",
      });
      browserLogsInAs("dev-sub");

      const result = await runCommand(loginCommand, ["--profile", "dev"]);

      expect(result.success).toBe(true);
      const pfConfig = await readPlatformConfig();
      expect(pfConfig.users).toEqual({
        "u@example.com": fileLogin("default-token"),
        [`${devUrl}|dev-sub`]: {
          storage: "keyring",
          token_expires_at: tokenExpiresAt,
          email: "u@example.com",
        },
      });
      expect(pfConfig.current_user).toBe("u@example.com");
      expect(pfConfig.profiles.dev?.user).toBe("dev-sub");
      expect(pfConfig.profiles.default?.user).toBe("u@example.com");
    });

    test("keeps the default-platform login when a browser login targets the platform of TAILOR_PLATFORM_URL", async () => {
      vi.stubEnv("TAILOR_PLATFORM_URL", devUrl);
      writePlatformConfig({
        version: 3,
        min_sdk_version: "2.0.0",
        users: { "u@example.com": fileLogin("default-token") },
        profiles: {},
        current_user: "u@example.com",
      });
      browserLogsInAs("dev-sub");

      const result = await runCommand(loginCommand, []);

      expect(result.success).toBe(true);
      const pfConfig = await readPlatformConfig();
      expect(Object.keys(pfConfig.users).toSorted()).toEqual([
        `${devUrl}|dev-sub`,
        "u@example.com",
      ]);
      expect(pfConfig.users["u@example.com"]).toEqual(fileLogin("default-token"));
    });

    test("leaves the other platform's profile on its own login when a browser login targets the default platform", async () => {
      writePlatformConfig({
        version: 3,
        min_sdk_version: "2.0.0",
        users: {
          "u@example.com": fileLogin("default-token"),
          [`${devUrl}|u@example.com`]: fileLogin("dev-token"),
        },
        profiles: { dev: devProfile },
        current_user: "u@example.com",
      });
      browserLogsInAs("default-sub");

      const result = await runCommand(loginCommand, []);

      expect(result.success).toBe(true);
      const pfConfig = await readPlatformConfig();
      expect(pfConfig.current_user).toBe("default-sub");
      expect(pfConfig.profiles.dev?.user).toBe("u@example.com");
      expect(pfConfig.users[`${devUrl}|u@example.com`]).toEqual(fileLogin("dev-token"));
    });
  });
});
