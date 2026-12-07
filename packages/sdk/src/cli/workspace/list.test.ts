import { aroundEach, describe, expect, test, vi } from "vitest";
import { initOperatorClient } from "#/cli/platform/client";
import { loadAccessToken, loadPlatformClientConfig } from "#/cli/platform/context";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { encodeExpiresAt, expiresAtLabelKey } from "./expiry";
import { listWorkspaces, listWorkspacesWithExpiry } from "./list";

vi.mock("#/cli/platform/client", async (importOriginal) => ({
  ...(await importOriginal()),
  initOperatorClient: vi.fn(),
}));

vi.mock("#/cli/platform/context", async (importOriginal) => ({
  ...(await importOriginal()),
  loadAccessToken: vi.fn(),
  loadPlatformClientConfig: vi.fn(),
}));

describe("listWorkspaces", () => {
  test("uses the selected profile for authentication and Platform selection", async () => {
    const platformConfig = { platformUrl: "https://api.staging.tailor.tech" };
    const client = mockOperatorClient({
      listWorkspaces: { workspaces: [], nextPageToken: "" },
    });
    vi.mocked(loadAccessToken).mockResolvedValue("staging-token");
    vi.mocked(loadPlatformClientConfig).mockResolvedValue(platformConfig);
    vi.mocked(initOperatorClient).mockResolvedValue(client);

    await expect(listWorkspaces({ profile: "staging" })).resolves.toEqual([]);
    expect(loadAccessToken).toHaveBeenCalledWith({ profile: "staging" });
    expect(loadPlatformClientConfig).toHaveBeenCalledWith({ profile: "staging" });
    expect(initOperatorClient).toHaveBeenCalledWith("staging-token", platformConfig);
  });

  test("rejects an explicitly empty profile instead of falling back", async () => {
    await expect(listWorkspaces({ profile: "" })).rejects.toThrow(/^Profile must not be empty$/);
    expect(loadAccessToken).not.toHaveBeenCalled();
  });
});

describe("listWorkspacesWithExpiry", () => {
  aroundEach(async (runTest) => {
    vi.clearAllMocks();
    vi.mocked(loadAccessToken).mockResolvedValue("token");
    vi.mocked(loadPlatformClientConfig).mockResolvedValue({});
    await runTest();
  });

  function stubClient(labelsByTrn: Record<string, Record<string, string>>) {
    const client = mockOperatorClient({
      listWorkspaces: {
        workspaces: [
          { id: "ws-expiring", name: "expiring", region: "us-west", organizationId: "org-1" },
          { id: "ws-bare", name: "bare", region: "us-west", organizationId: "org-1" },
          { id: "ws-broken", name: "broken", region: "us-west", organizationId: "org-1" },
          { id: "ws-unreadable", name: "unreadable", region: "us-west", organizationId: "org-1" },
        ],
        nextPageToken: "",
      },
      getMetadata: (request) => {
        const trn = request.trn ?? "";
        if (trn === "trn:v1:workspace:ws-unreadable") {
          return Promise.reject(new Error("permission denied"));
        }
        return Promise.resolve({ metadata: { labels: labelsByTrn[trn] ?? {} } });
      },
    });
    vi.mocked(initOperatorClient).mockResolvedValue(client);
    return client;
  }

  test("distinguishes a recorded expiry from none, an unwritable value, and a failed read", async () => {
    const expiresAt = new Date("2030-01-01T00:00:00.000Z");
    stubClient({
      "trn:v1:workspace:ws-expiring": { [expiresAtLabelKey]: encodeExpiresAt(expiresAt) },
      "trn:v1:workspace:ws-broken": { [expiresAtLabelKey]: "not-an-expiry" },
    });

    const { items: workspaces } = await listWorkspacesWithExpiry();

    expect(workspaces.map(({ name, expiresAt: reported }) => [name, reported])).toEqual([
      ["expiring", expiresAt.toISOString()],
      ["bare", null],
      ["broken", "invalid"],
      ["unreadable", "unavailable"],
    ]);
  });

  test("reports more workspaces beyond the limit without reading the extra one's expiry", async () => {
    const client = stubClient({});

    const listed = await listWorkspacesWithExpiry({ limit: 2 });

    expect(listed.truncated).toBe(true);
    expect(listed.items.map(({ name }) => name)).toEqual(["expiring", "bare"]);
    expect(client.getMetadata).toHaveBeenCalledTimes(2);
  });
});
