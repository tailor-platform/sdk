import { runCommand } from "@politty/zod";
import { aroundEach, describe, expect, test, vi } from "vitest";
import { writePlatformConfig } from "#/cli/platform/context";
import { resetKeyringState } from "#/cli/platform/token-store";
import { captureStdout } from "#/cli/test-helpers/capture-output";
import { fakeCliDeps, type FakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { tempPlatformConfigDirForTest } from "#/cli/test-helpers/platform-config-dir";
import {
  platformLoginForTest,
  testAccessToken,
  testWorkspaceId,
} from "#/cli/test-helpers/platform-login";
import { silenceLogger } from "#/cli/test-helpers/silence-logger";
import { logger } from "#/cli/ui/logger";
import { decodeExpiresAt, encodeExpiresAt, expiresAtLabelKey } from "#/cli/workspace/expiry";
import { clearCommand } from "./clear";
import { setCommand } from "./set";

const workspaceId = "12345678-1234-4abc-8def-123456789012";
const workspaceTrn = `trn:v1:workspace:${workspaceId}`;

let deps: FakeCliDeps;

function seedConfig() {
  writePlatformConfig({
    version: 3,
    min_sdk_version: "2.0.0",
    users: {
      "u@example.com": {
        storage: "file",
        token_expires_at: "2099-12-31T00:00:00Z",
        access_token: "mock-token",
        refresh_token: undefined,
      },
    },
    profiles: {},
    current_user: "u@example.com",
  });
}

function stubClient(labels: Record<string, string> = {}) {
  const client = mockOperatorClient({
    getMetadata: { metadata: { labels } },
    setMetadata: {},
  });
  deps.initOperatorClient.mockResolvedValue(client);
  return client;
}

aroundEach(async (runTest) => {
  tempPlatformConfigDirForTest();
  await runTest();
});

describe("workspace ttl", () => {
  aroundEach(async (runTest) => {
    vi.clearAllMocks();
    deps = fakeCliDeps();
    resetKeyringState();
    vi.stubEnv("TAILOR_PLATFORM_PROFILE", undefined);
    vi.stubEnv("TAILOR_PLATFORM_TOKEN", "mock-token");
    seedConfig();
    await runTest();
    vi.unstubAllEnvs();
  });

  describe("set", () => {
    test("records an expiry measured from now, not from the workspace's creation", async () => {
      const client = stubClient();
      using _logger = silenceLogger("success");
      const before = Date.now();

      const result = await runCommand(setCommand, ["--workspace-id", workspaceId, "--ttl", "24h"], {
        deps,
      });

      expect(result.success).toBe(true);
      const written = client.setMetadata.mock.calls[0]?.[0];
      expect(written?.trn).toBe(workspaceTrn);
      const expiresAt = decodeExpiresAt(written?.labels?.[expiresAtLabelKey]);
      expect(expiresAt).toBeDefined();
      // Truncated to whole seconds, so allow the second the write straddled.
      expect(expiresAt?.getTime()).toBeGreaterThanOrEqual(before + 86_400_000 - 1000);
      expect(expiresAt?.getTime()).toBeLessThanOrEqual(Date.now() + 86_400_000);
    });

    test("replaces an existing expiry while keeping the workspace's other labels", async () => {
      const client = stubClient({ "sdk-name": "keep-me", [expiresAtLabelKey]: "s-1" });
      using _logger = silenceLogger("success");

      await runCommand(setCommand, ["--workspace-id", workspaceId, "--ttl", "1h"], { deps });

      const written = client.setMetadata.mock.calls[0]?.[0];
      expect(written?.labels?.["sdk-name"]).toBe("keep-me");
      expect(written?.labels?.[expiresAtLabelKey]).not.toBe("s-1");
    });

    test("recovers a workspace whose recorded value this CLI could not have written", async () => {
      const client = stubClient({ [expiresAtLabelKey]: "not-an-expiry" });
      using _logger = silenceLogger("success");

      const result = await runCommand(setCommand, ["--workspace-id", workspaceId, "--ttl", "1h"], {
        deps,
      });

      expect(result.success).toBe(true);
      const written = client.setMetadata.mock.calls[0]?.[0];
      expect(decodeExpiresAt(written?.labels?.[expiresAtLabelKey])).toBeDefined();
    });

    test("prints the workspace and the expiry it records under JSON output", async () => {
      vi.useFakeTimers({ now: Date.parse("2026-10-04T00:00:00.750Z"), toFake: ["Date"] });
      try {
        const client = stubClient();
        using _json = jsonMode();
        using _logger = silenceLogger("success");
        using stdout = captureStdout();

        await runCommand(setCommand, ["--workspace-id", workspaceId, "--ttl", "1h"], { deps });

        const written = client.setMetadata.mock.calls[0]?.[0];
        expect(decodeExpiresAt(written?.labels?.[expiresAtLabelKey])?.toISOString()).toBe(
          "2026-10-04T01:00:00.000Z",
        );
        expect(JSON.parse(stdout.output)).toEqual({
          changed: true,
          workspaceId,
          expiresAt: "2026-10-04T01:00:00.000Z",
        });
      } finally {
        vi.useRealTimers();
      }
    });

    test("reports the expiry it records in the success message", async () => {
      vi.useFakeTimers({ now: Date.parse("2026-10-04T00:00:00.750Z"), toFake: ["Date"] });
      try {
        stubClient();
        using _logger = silenceLogger("out");
        using successSpy = vi.spyOn(logger, "success").mockImplementation(() => {});

        await runCommand(setCommand, ["--workspace-id", workspaceId, "--ttl", "1h"], { deps });

        expect(successSpy).toHaveBeenCalledWith(
          "Workspace becomes prunable at 2026-10-04T01:00:00.000Z.",
        );
      } finally {
        vi.useRealTimers();
      }
    });

    test("reports no change under JSON output when the workspace already records that expiry", async () => {
      const now = Date.parse("2026-10-04T00:00:00.500Z");
      vi.useFakeTimers({ now, toFake: ["Date"] });
      try {
        const client = stubClient({
          [expiresAtLabelKey]: encodeExpiresAt(new Date(now + 3_600_000)),
        });
        using _json = jsonMode();
        using _logger = silenceLogger("success");
        using stdout = captureStdout();

        await runCommand(setCommand, ["--workspace-id", workspaceId, "--ttl", "1h"], { deps });

        expect(client.setMetadata).not.toHaveBeenCalled();
        expect(JSON.parse(stdout.output)).toEqual({
          changed: false,
          workspaceId,
          expiresAt: "2026-10-04T01:00:00.000Z",
        });
      } finally {
        vi.useRealTimers();
      }
    });

    test.each([
      ["24", "Invalid duration format"],
      ["50000000d", "TTL must be less than 50,000,000 days"],
    ])("rejects --ttl %s before calling the platform", async (ttl, message) => {
      const client = stubClient();
      using _logger = silenceLogger("success", "error");

      const result = await runCommand(setCommand, ["--workspace-id", workspaceId, "--ttl", ttl], {
        deps,
      });

      expect(result.success).toBe(false);
      expect(String(result.error)).toContain(message);
      expect(client.setMetadata).not.toHaveBeenCalled();
    });
  });

  describe("clear", () => {
    test("removes the expiry key rather than blanking it, keeping other labels", async () => {
      const client = stubClient({ "sdk-name": "keep-me", [expiresAtLabelKey]: "s-1" });
      using _logger = silenceLogger("success");

      const result = await runCommand(clearCommand, ["--workspace-id", workspaceId], { deps });

      expect(result.success).toBe(true);
      const written = client.setMetadata.mock.calls[0]?.[0];
      expect(written?.trn).toBe(workspaceTrn);
      expect(expiresAtLabelKey in (written?.labels ?? {})).toBe(false);
      expect(written?.labels?.["sdk-name"]).toBe("keep-me");
    });

    test.each<{ name: string; labels: Record<string, string>; changed: boolean }>([
      { name: "a recorded expiry", labels: { [expiresAtLabelKey]: "s-1" }, changed: true },
      { name: "no expiry", labels: {}, changed: false },
    ])("prints whether it dropped $name under JSON output", async ({ labels, changed }) => {
      stubClient(labels);
      using _json = jsonMode();
      using _logger = silenceLogger("success");
      using stdout = captureStdout();

      await runCommand(clearCommand, ["--workspace-id", workspaceId], { deps });

      expect(JSON.parse(stdout.output)).toEqual({ changed, workspaceId, expiresAt: null });
    });

    test("succeeds without writing when the workspace records no expiry", async () => {
      const client = stubClient({ "sdk-name": "keep-me" });
      using _logger = silenceLogger("success");

      const result = await runCommand(clearCommand, ["--workspace-id", workspaceId], { deps });

      expect(result.success).toBe(true);
      expect(client.setMetadata).not.toHaveBeenCalled();
    });
  });
});

test("workspace ttl set targets the workspace the environment names, with the stored login", async () => {
  platformLoginForTest({ workspaceId: testWorkspaceId });
  const client = mockOperatorClient({ getMetadata: { metadata: { labels: {} } }, setMetadata: {} });
  const loginDeps = fakeCliDeps({ client });
  using _logger = silenceLogger("success");

  const result = await runCommand(setCommand, ["--ttl", "1h"], { deps: loginDeps });

  expect(result.success).toBe(true);
  expect(loginDeps.initOperatorClient.mock.calls[0]?.[0]).toBe(testAccessToken);
  expect(client.setMetadata.mock.calls[0]?.[0]?.trn).toBe(`trn:v1:workspace:${testWorkspaceId}`);
});
