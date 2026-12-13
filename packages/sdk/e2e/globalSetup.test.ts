import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { stubOsTempDir, tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { initOperatorClient } from "../src/cli/platform/client";
import { loadAccessToken, loadUserWorkspaceDefaults } from "../src/cli/platform/context";
import {
  mockOperatorClient,
  type OperatorClientMocks,
} from "../src/cli/test-helpers/operator-client";
import { decodeExpiresAt, expiresAtLabelKey } from "../src/cli/workspace/expiry";
import { createTrackedWorkspace, resolveE2EWorkspaceLocation, trackWorkspace } from "./globalSetup";

// oxlint-disable-next-line local/no-platform-module-mock -- globalSetup.ts creates its client without CLI deps
vi.mock("../src/cli/platform/context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/cli/platform/context")>()),
  loadUserWorkspaceDefaults: vi.fn(),
  loadAccessToken: vi.fn(),
}));

// oxlint-disable-next-line local/no-platform-module-mock -- globalSetup.ts creates its client without CLI deps
vi.mock("../src/cli/platform/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/cli/platform/client")>()),
  initOperatorClient: vi.fn(),
}));

const workspaceId = "00000000-0000-4000-8000-000000000001";
const trackingFile = path.join(os.tmpdir(), "e2e-workspaces", workspaceId);

function fakeClient(setMetadata: OperatorClientMocks<"setMetadata">["setMetadata"]) {
  return mockOperatorClient({
    getMetadata: { metadata: { labels: {} } },
    setMetadata,
    deleteWorkspace: {},
  });
}

describe("trackWorkspace", () => {
  afterEach(() => {
    fs.rmSync(trackingFile, { force: true });
  });

  test("records an expiry 24 hours after the workspace is tracked", async () => {
    const client = fakeClient(async () => ({}));
    const before = Date.now();

    await trackWorkspace(client, workspaceId);

    const labels = client.setMetadata.mock.calls[0]?.[0].labels;
    const expiresAt = decodeExpiresAt(labels?.[expiresAtLabelKey])?.getTime() ?? 0;
    const day = 24 * 60 * 60 * 1000;
    expect(expiresAt).toBeGreaterThanOrEqual(before + day - 1000);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + day);
    expect(client.deleteWorkspace).not.toHaveBeenCalled();
  });

  test("deletes the workspace and rethrows when the expiry cannot be recorded", async () => {
    const client = fakeClient(async () => {
      throw new Error("metadata unavailable");
    });

    await expect(trackWorkspace(client, workspaceId)).rejects.toThrow("metadata unavailable");

    expect(client.deleteWorkspace).toHaveBeenCalledWith({ workspaceId });
    expect(fs.existsSync(trackingFile)).toBe(false);
  });

  test("rethrows the expiry error even when the cleanup delete fails too", async () => {
    const client = fakeClient(async () => {
      throw new Error("metadata unavailable");
    });
    client.deleteWorkspace.mockRejectedValue(new Error("delete denied"));

    await expect(trackWorkspace(client, workspaceId)).rejects.toThrow("metadata unavailable");
  });
});

describe("createTrackedWorkspace", () => {
  const createdId = "00000000-0000-4000-8000-000000000002";
  const createdTrackingFile = path.join(os.tmpdir(), "e2e-workspaces", createdId);

  function creatingClient() {
    return mockOperatorClient({
      listAvailableWorkspaceRegions: { regions: ["asia-northeast"] },
      createWorkspace: { workspace: { id: createdId } },
      getMetadata: { metadata: { labels: {} } },
      setMetadata: {},
    });
  }

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.stubEnv("TAILOR_PLATFORM_WORKSPACE_REGION", undefined);
    vi.stubEnv("TAILOR_PLATFORM_ORGANIZATION_ID", undefined);
    vi.stubEnv("TAILOR_PLATFORM_FOLDER_ID", undefined);
  });

  afterEach(() => {
    fs.rmSync(createdTrackingFile, { force: true });
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.mocked(loadUserWorkspaceDefaults).mockReset();
  });

  test("creates the workspace in the e2e region and location and tracks it for cleanup", async () => {
    vi.stubEnv("TAILOR_PLATFORM_ORGANIZATION_ID", "env-org");
    vi.stubEnv("TAILOR_PLATFORM_FOLDER_ID", "env-folder");
    const client = creatingClient();

    await expect(createTrackedWorkspace(client, "e2e-ws-mabc")).resolves.toBe(createdId);

    expect(client.listAvailableWorkspaceRegions).toHaveBeenCalledWith({});
    expect(client.createWorkspace).toHaveBeenCalledWith({
      workspaceName: "e2e-ws-mabc",
      workspaceRegion: "asia-northeast",
      deleteProtection: false,
      organizationId: "env-org",
      folderId: "env-folder",
    });
    expect(fs.existsSync(createdTrackingFile)).toBe(true);
  });

  test("creates the workspace at the given placement without resolving the e2e defaults", async () => {
    const client = creatingClient();
    const placement = {
      workspaceRegion: "us-west",
      organizationId: "source-org",
      folderId: "source-folder",
    };

    await createTrackedWorkspace(client, "e2e-ws-mabc-migration-target", placement);

    expect(client.createWorkspace).toHaveBeenCalledWith({
      workspaceName: "e2e-ws-mabc-migration-target",
      deleteProtection: false,
      ...placement,
    });
    expect(client.listAvailableWorkspaceRegions).not.toHaveBeenCalled();
    expect(loadUserWorkspaceDefaults).not.toHaveBeenCalled();
  });
});

describe("resolveE2EWorkspaceLocation", () => {
  const userDefaults = { organizationId: "default-org", folderId: "default-folder" };

  beforeEach(() => {
    vi.mocked(loadUserWorkspaceDefaults).mockResolvedValue(userDefaults);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.mocked(loadUserWorkspaceDefaults).mockReset();
  });

  test("uses the organization and folder from the environment when both are set", async () => {
    vi.stubEnv("TAILOR_PLATFORM_ORGANIZATION_ID", "env-org");
    vi.stubEnv("TAILOR_PLATFORM_FOLDER_ID", "env-folder");

    await expect(resolveE2EWorkspaceLocation()).resolves.toEqual({
      organizationId: "env-org",
      folderId: "env-folder",
    });
    expect(loadUserWorkspaceDefaults).not.toHaveBeenCalled();
  });

  test("does not mix in the user's default folder when only the organization is set", async () => {
    vi.stubEnv("TAILOR_PLATFORM_ORGANIZATION_ID", "env-org");
    vi.stubEnv("TAILOR_PLATFORM_FOLDER_ID", "");

    await expect(resolveE2EWorkspaceLocation()).resolves.toEqual({
      organizationId: "env-org",
      folderId: undefined,
    });
  });

  test("treats empty environment variables as not set", async () => {
    vi.stubEnv("TAILOR_PLATFORM_ORGANIZATION_ID", "");
    vi.stubEnv("TAILOR_PLATFORM_FOLDER_ID", "");

    await expect(resolveE2EWorkspaceLocation()).resolves.toEqual(userDefaults);
  });

  test("falls back to the user's default organization and folder without environment variables", async () => {
    vi.stubEnv("TAILOR_PLATFORM_ORGANIZATION_ID", undefined);
    vi.stubEnv("TAILOR_PLATFORM_FOLDER_ID", undefined);

    await expect(resolveE2EWorkspaceLocation()).resolves.toEqual(userDefaults);
  });

  test("returns no location when neither the environment nor the user provides one", async () => {
    vi.stubEnv("TAILOR_PLATFORM_ORGANIZATION_ID", undefined);
    vi.stubEnv("TAILOR_PLATFORM_FOLDER_ID", undefined);
    vi.mocked(loadUserWorkspaceDefaults).mockResolvedValue(undefined);

    await expect(resolveE2EWorkspaceLocation()).resolves.toEqual({
      organizationId: undefined,
      folderId: undefined,
    });
  });
});

describe("teardown", () => {
  let tmpRoot: string;
  let trackingDir: string;
  const client = mockOperatorClient({ deleteWorkspace: {} });

  async function loadTeardown() {
    vi.resetModules();
    return (await import("./globalSetup")).teardown;
  }

  beforeEach(() => {
    tmpRoot = tempDirForTest("e2e-teardown-test-");
    trackingDir = path.join(tmpRoot, "e2e-workspaces");
    stubOsTempDir(tmpRoot);
    vi.stubEnv("TAILOR_PLATFORM_TOKEN", undefined);
    client.deleteWorkspace.mockReset().mockResolvedValue({});
    vi.mocked(loadAccessToken).mockReset().mockResolvedValue("profile-token");
    vi.mocked(initOperatorClient).mockReset().mockResolvedValue(client);
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  function track(...ids: string[]) {
    fs.mkdirSync(trackingDir, { recursive: true });
    for (const id of ids) fs.writeFileSync(path.join(trackingDir, id), "");
  }

  test("deletes tracked workspaces even without the token environment variable", async () => {
    track("ws-a", "ws-b");
    const teardown = await loadTeardown();

    await teardown();

    expect(client.deleteWorkspace).toHaveBeenCalledTimes(2);
    expect(client.deleteWorkspace).toHaveBeenCalledWith({ workspaceId: "ws-a" });
    expect(client.deleteWorkspace).toHaveBeenCalledWith({ workspaceId: "ws-b" });
  });

  test("does not authenticate when no workspace is tracked", async () => {
    const teardown = await loadTeardown();

    await teardown();

    expect(loadAccessToken).not.toHaveBeenCalled();
  });

  test("warns instead of throwing when authentication cannot be resolved", async () => {
    track("ws-a");
    vi.mocked(loadAccessToken).mockRejectedValue(new Error("Tailor Platform token not found."));
    const teardown = await loadTeardown();

    await expect(teardown()).resolves.toBeUndefined();

    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining("authentication unavailable"),
      expect.any(Error),
    );
    expect(client.deleteWorkspace).not.toHaveBeenCalled();
  });
});
