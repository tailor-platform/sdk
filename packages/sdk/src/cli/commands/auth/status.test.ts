import * as fs from "node:fs";
import { runCommand } from "@politty/zod";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { isCLIError } from "#/cli/errors/errors";
import { collectWarnings } from "#/cli/errors/warnings";
import { loadAuthStatus, writePlatformConfig } from "#/cli/platform/context";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { tempPlatformConfigDirForTest } from "#/cli/test-helpers/platform-config-dir";
import { silenceLogger } from "#/cli/test-helpers/silence-logger";
import { logger } from "#/cli/ui/logger";
import { statusCommand } from "./status";
import type * as TokenStoreModule from "#/cli/platform/token-store";

vi.mock("#/cli/platform/token-store", async (importOriginal) => {
  const actual = await importOriginal<typeof TokenStoreModule>();
  return { ...actual, isKeyringAvailable: vi.fn().mockResolvedValue(false) };
});

const workspaceId = "123e4567-e89b-12d3-a456-426614174000";
const future = "2999-01-01T00:00:00.000Z";
const past = "2000-01-01T00:00:00.000Z";

interface WriteConfigOptions {
  expired?: boolean;
  refreshable?: boolean;
  readonly?: boolean;
}

function writeConfig(options?: WriteConfigOptions) {
  const userEntry = {
    storage: "file" as const,
    access_token: "secret-access-token",
    ...(options?.refreshable ? { refresh_token: "secret-refresh-token" } : {}),
    token_expires_at: options?.expired ? past : future,
  };
  writePlatformConfig({
    version: 3,
    min_sdk_version: "2.0.0",
    users: {
      alice: userEntry,
      "https://platform.example.com|alice": userEntry,
    },
    profiles: {
      staging: {
        user: "alice",
        workspace_id: workspaceId,
        readonly: options?.readonly,
        platform_url: "https://platform.example.com",
      },
    },
    current_user: "alice",
  });
}

let configDir: string;

beforeEach(() => {
  configDir = tempPlatformConfigDirForTest();
  vi.unstubAllEnvs();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("auth status", () => {
  test("resolves an environment token without exposing it", async () => {
    writeConfig();
    vi.stubEnv("TAILOR_PLATFORM_TOKEN", "environment-secret");

    const status = await loadAuthStatus({ profile: "staging" });

    expect(status).toMatchObject({
      authenticated: true,
      identity: null,
      identitySource: "environment",
      profile: "staging",
      workspaceId,
      permission: "write",
      platformUrl: "https://platform.example.com",
      tokenStatus: "environment",
    });
    expect(JSON.stringify(status)).not.toContain("environment-secret");
  });

  test("resolves an environment token with a missing profile", async () => {
    writeConfig();
    vi.stubEnv("TAILOR_PLATFORM_TOKEN", "environment-secret");

    await expect(
      collectWarnings(() => loadAuthStatus({ profile: "missing" })),
    ).resolves.toMatchObject({
      value: { authenticated: true, profile: "missing", tokenStatus: "environment" },
      warnings: [],
    });
  });

  test("resolves an environment token when the config cannot be read", async () => {
    fs.mkdirSync(`${configDir}/config.yaml`, { recursive: true });
    vi.stubEnv("TAILOR_PLATFORM_TOKEN", "environment-secret");

    await expect(loadAuthStatus({ profile: "staging" })).resolves.toMatchObject({
      authenticated: true,
      profile: "staging",
      tokenStatus: "environment",
    });
  });

  test.each([["environment-secret"], [undefined]])(
    "reads TAILOR_PLATFORM_WORKSPACE_ID and TAILOR_PLATFORM_PROFILE, counting an empty value as unset (TAILOR_PLATFORM_TOKEN=%s)",
    async (token) => {
      writeConfig();
      if (token) vi.stubEnv("TAILOR_PLATFORM_TOKEN", token);
      vi.stubEnv("TAILOR_PLATFORM_WORKSPACE_ID", "");
      vi.stubEnv("TAILOR_PLATFORM_PROFILE", "");

      await expect(loadAuthStatus({ profile: "staging" })).resolves.toMatchObject({
        workspaceId,
      });
      await expect(loadAuthStatus()).resolves.toMatchObject({ profile: null, workspaceId: null });
    },
  );

  test.each([["environment-secret"], [undefined]])(
    "reports TAILOR_PLATFORM_WORKSPACE_ID with a warning when a typed profile is for another workspace (TAILOR_PLATFORM_TOKEN=%s)",
    async (token) => {
      writeConfig();
      using _logger = silenceLogger("warn", "log", "out");
      const variableWorkspaceId = "00000000-0000-4000-8000-000000000001";
      if (token) vi.stubEnv("TAILOR_PLATFORM_TOKEN", token);
      vi.stubEnv("TAILOR_PLATFORM_WORKSPACE_ID", variableWorkspaceId);
      const status = (argv: string[]) => collectWarnings(() => runCommand(statusCommand, argv));

      const typed = await status(["--profile", "staging"]);

      expect(logger.out).toHaveBeenLastCalledWith(
        expect.objectContaining({ workspaceId: variableWorkspaceId }),
      );
      expect(typed.warnings).toMatchObject([
        {
          type: "profileWorkspaceConflict",
          message: expect.stringContaining("PROFILE_WORKSPACE_CONFLICT"),
          suggestion: expect.stringContaining("--workspace-id"),
          context: {
            profile: "staging",
            profileWorkspaceId: workspaceId,
            variableWorkspaceId,
          },
        },
      ]);

      vi.stubEnv("TAILOR_PLATFORM_PROFILE", "staging");
      expect((await status([])).warnings).toEqual([]);
      expect(logger.out).toHaveBeenLastCalledWith(
        expect.objectContaining({ workspaceId: variableWorkspaceId }),
      );
    },
  );

  test("ignores TAILOR_TOKEN", async () => {
    writeConfig();
    vi.stubEnv("TAILOR_TOKEN", "environment-secret");

    await expect(loadAuthStatus()).resolves.toMatchObject({ tokenStatus: "valid" });
  });

  test.each([
    [undefined, "profile", "valid", true, "write"],
    [{ readonly: true }, "profile", "valid", true, "read"],
    [{ expired: true }, "profile", "expired", false, "write"],
    [{ expired: true, refreshable: true }, "profile", "refreshable", true, "write"],
  ] as const)(
    "reports stored token metadata for %#",
    async (options, identitySource, tokenStatus, authenticated, permission) => {
      writeConfig(options);
      await expect(loadAuthStatus({ profile: "staging" })).resolves.toMatchObject({
        identity: "alice",
        identitySource,
        tokenStatus,
        authenticated,
        permission,
      });
    },
  );

  test("uses the default user without a profile", async () => {
    writeConfig();
    await expect(loadAuthStatus()).resolves.toMatchObject({
      identity: "alice",
      identitySource: "default",
      profile: null,
      workspaceId: null,
      tokenStatus: "valid",
    });
  });

  test("rejects a missing profile", async () => {
    writeConfig();
    await expect(loadAuthStatus({ profile: "missing" })).rejects.toThrow(
      'Profile "missing" not found',
    );
  });

  test("returns a non-zero result for a missing token", async () => {
    writePlatformConfig({
      version: 3,
      min_sdk_version: "2.0.0",
      users: {},
      profiles: { staging: { user: "alice", workspace_id: workspaceId } },
      current_user: null,
    });
    const result = await runCommand(statusCommand, ["--profile", "staging"]);
    expect(result.success).toBe(false);
    const error = result.success ? undefined : result.error;
    expect(isCLIError(error) && error.code).toBe("NOT_AUTHENTICATED");
    expect(isCLIError(error) && error.next).toEqual({
      command: "tailor",
      args: ["login", "--profile=staging"],
    });
  });

  test("emits structured JSON without token values", async () => {
    writeConfig({ refreshable: true });
    using _json = jsonMode();
    const output = vi.spyOn(console, "log").mockImplementation(() => undefined);

    const result = await runCommand(statusCommand, ["--profile", "staging"]);

    expect(result.success).toBe(true);
    const json = output.mock.calls.map(([line]) => String(line)).join("\n");
    expect(JSON.parse(json)).toMatchObject({ identity: "alice", tokenStatus: "valid" });
    expect(json).not.toContain("secret-access-token");
    expect(json).not.toContain("secret-refresh-token");
  });
});
