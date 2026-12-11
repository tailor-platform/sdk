import { EventEmitter } from "node:events";
import { runCommand } from "@politty/zod";
import * as path from "pathe";
import { aroundEach, describe, expect, test, vi } from "vitest";
import { getErrorDiagnostics } from "#/cli/errors/error-diagnostics";
import { isCLIError } from "#/cli/errors/errors";
import {
  closeConnectionPool,
  fetchPlatformMachineUserToken,
  fetchUserInfo,
  initOAuth2Client,
} from "#/cli/platform/client";
import { readPlatformConfig, writePlatformConfig } from "#/cli/platform/context";
import { resetKeyringState } from "#/cli/platform/token-store";
import { captureStdout } from "#/cli/test-helpers/capture-output";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { tempPlatformConfigDirForTest } from "#/cli/test-helpers/platform-config-dir";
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
const getAuthorizeUriMock = vi.hoisted(() => vi.fn());
const getTokenFromCodeRedirectMock = vi.hoisted(() => vi.fn());

vi.mock("open", () => ({
  default: openMock,
}));

vi.mock("#/cli/platform/client", async (importOriginal) => ({
  ...(await importOriginal()),
  closeConnectionPool: vi.fn(),
  fetchPlatformMachineUserToken: vi.fn(),
  fetchUserInfo: vi.fn(),
  initOAuth2Client: vi.fn(() => ({
    authorizationCode: {
      getAuthorizeUri: getAuthorizeUriMock,
      getTokenFromCodeRedirect: getTokenFromCodeRedirectMock,
    },
  })),
}));

type CallbackResponse = { status: number; contentType: string | null; body: string };

async function fetchCallbackResponse(
  path = "/callback?code=browser-code&state=s",
): Promise<CallbackResponse> {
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
    await runTest();
  });

  test("rejects a profile user mismatch with a profile update command", async () => {
    vi.mocked(fetchPlatformMachineUserToken).mockResolvedValue({
      accessToken: "dev-token",
      refreshToken: "",
      expiresAt: Date.parse("2099-01-01T00:00:00.000Z"),
    });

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
    expect(fetchPlatformMachineUserToken).toHaveBeenCalledWith("machine-client", "secret", {
      platformUrl: "https://api.dev.tailor.tech",
    });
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
      token_expires_at: "2099-01-01T00:00:00.000Z",
    });
    expect(closeConnectionPool).toHaveBeenCalledTimes(1);
  });

  test("rejects a browser profile user mismatch with a profile update command", async () => {
    using _argv = tailorArgv(["login", "--profile", "dev", "-e", ".env"]);
    getAuthorizeUriMock.mockResolvedValue("https://auth.example.test/authorize");
    getTokenFromCodeRedirectMock.mockResolvedValue({
      accessToken: "browser-token",
      refreshToken: "browser-refresh-token",
      expiresAt: Date.parse("2099-01-01T00:00:00.000Z"),
    });
    vi.mocked(fetchUserInfo).mockResolvedValue({
      sub: "browser@example.com",
      email: "browser@example.com",
    });
    openMock.mockImplementation(async () => {
      await fetch("http://localhost:8085/callback?code=browser-code&state=browser-state");
    });

    const result = await runCommand(loginCommand, ["--profile", "dev"]);

    expect(result.success).toBe(false);
    expect(initOAuth2Client).toHaveBeenCalledWith({
      platformUrl: "https://api.dev.tailor.tech",
    });
    expect(getTokenFromCodeRedirectMock).toHaveBeenCalledWith(
      "http://localhost:8085/callback?code=browser-code&state=browser-state",
      {
        redirectUri: "http://localhost:8085/callback",
        state: expect.any(String),
        codeVerifier: expect.any(String),
      },
    );
    expect(fetchUserInfo).toHaveBeenCalledWith("browser-token", {
      platformUrl: "https://api.dev.tailor.tech",
    });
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
      token_expires_at: "2099-01-01T00:00:00.000Z",
    });
    expect(closeConnectionPool).toHaveBeenCalledTimes(1);
  });

  test("returns an HTML page telling the user to close the tab after a successful browser login", async () => {
    getAuthorizeUriMock.mockResolvedValue("https://auth.example.test/authorize");
    getTokenFromCodeRedirectMock.mockResolvedValue({
      accessToken: "browser-token",
      refreshToken: "browser-refresh-token",
      expiresAt: Date.parse("2099-01-01T00:00:00.000Z"),
    });
    vi.mocked(fetchUserInfo).mockResolvedValue({
      sub: "browser-sub",
      email: "browser@example.com",
    });
    let pending: Promise<CallbackResponse> | undefined;
    openMock.mockImplementation(async () => {
      pending = fetchCallbackResponse();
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
    getAuthorizeUriMock.mockResolvedValue("https://auth.example.test/authorize");
    getTokenFromCodeRedirectMock.mockResolvedValue({
      accessToken: "browser-token",
      refreshToken: "browser-refresh-token",
      expiresAt: Date.parse("2099-01-01T00:00:00.000Z"),
    });
    vi.mocked(fetchUserInfo).mockResolvedValue({
      sub: "browser@example.com",
      email: "browser@example.com",
    });
    let pending: Promise<CallbackResponse> | undefined;
    openMock.mockImplementation(async () => {
      pending = fetchCallbackResponse();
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
    getAuthorizeUriMock.mockResolvedValue("https://auth.example.test/authorize");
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
    getAuthorizeUriMock.mockResolvedValue("https://auth.example.test/authorize");
    getTokenFromCodeRedirectMock.mockRejectedValue(new Error("secret-internal-detail"));
    let pending: Promise<CallbackResponse> | undefined;
    openMock.mockImplementation(async () => {
      pending = fetchCallbackResponse();
      await pending;
    });

    const result = await runCommand(loginCommand, []);
    const body = (await pending)?.body ?? "";

    expect(result.success).toBe(false);
    expect(body).toContain("Authentication failed");
    expect(body).not.toContain("secret-internal-detail");
  });

  test("fails login when the authorization URL cannot be prepared", async () => {
    getAuthorizeUriMock.mockRejectedValue(new TypeError("fetch failed"));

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
    vi.mocked(fetchPlatformMachineUserToken).mockResolvedValue({
      accessToken: "dev-token",
      refreshToken: "",
      expiresAt: Date.parse("2099-01-01T00:00:00.000Z"),
    });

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
    vi.mocked(fetchPlatformMachineUserToken).mockResolvedValue({
      accessToken: "dev-token",
      refreshToken: "",
      expiresAt: Date.parse("2099-01-01T00:00:00.000Z"),
    });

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
    vi.mocked(fetchPlatformMachineUserToken).mockResolvedValue({
      accessToken: "dev-token",
      refreshToken: "",
      expiresAt: Date.parse("2099-01-01T00:00:00.000Z"),
    });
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
    vi.mocked(fetchPlatformMachineUserToken).mockResolvedValue({
      accessToken: "dev-token",
      refreshToken: "",
      expiresAt: Date.parse("2099-01-01T00:00:00.000Z"),
    });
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
    vi.mocked(fetchPlatformMachineUserToken).mockResolvedValue({
      accessToken: "machine-token",
      refreshToken: "",
      expiresAt: Date.parse("2099-01-01T00:00:00.000Z"),
    });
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
    expect(fetchPlatformMachineUserToken).not.toHaveBeenCalled();
  });

  test("prints the browser user under JSON output", async () => {
    getAuthorizeUriMock.mockResolvedValue("https://auth.example.test/authorize");
    getTokenFromCodeRedirectMock.mockResolvedValue({
      accessToken: "browser-token",
      refreshToken: "browser-refresh-token",
      expiresAt: Date.parse("2099-01-01T00:00:00.000Z"),
    });
    vi.mocked(fetchUserInfo).mockResolvedValue({
      sub: "browser-sub",
      email: "browser@example.com",
    });
    openMock.mockImplementation(async () => {
      await fetch("http://localhost:8085/callback?code=browser-code&state=browser-state");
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
    vi.mocked(fetchPlatformMachineUserToken).mockResolvedValue({
      accessToken: "dev-token",
      refreshToken: "",
      expiresAt: Date.parse("2099-01-01T00:00:00.000Z"),
    });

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
      token_expires_at: "2099-01-01T00:00:00.000Z",
    });
  });
});
