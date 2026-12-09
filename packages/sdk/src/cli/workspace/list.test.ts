import { aroundEach, describe, expect, test, vi } from "vitest";
import { loadPlatformClientConfig } from "#/cli/platform/context";
import { fakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import {
  platformLoginForTest,
  testProfileToken,
  testWorkspaceId,
} from "#/cli/test-helpers/platform-login";
import { encodeExpiresAt, expiresAtLabelKey } from "./expiry";
import { listWorkspacesWith, listWorkspacesWithExpiry } from "./list";

vi.mock("#/cli/platform/context", async (importOriginal) => ({
  ...(await importOriginal()),
  loadPlatformClientConfig: vi.fn(),
}));

describe("listWorkspaces", () => {
  test("uses the selected profile for authentication and Platform selection", async () => {
    platformLoginForTest({ profiles: { staging: { workspaceId: testWorkspaceId } } });
    const platformConfig = { platformUrl: "https://api.staging.tailor.tech" };
    const client = mockOperatorClient({
      listWorkspaces: { workspaces: [], nextPageToken: "" },
    });
    const deps = fakeCliDeps({ client });
    vi.mocked(loadPlatformClientConfig).mockResolvedValue(platformConfig);

    await expect(listWorkspacesWith(deps, { profile: "staging" })).resolves.toEqual([]);
    expect(loadPlatformClientConfig).toHaveBeenCalledWith({ profile: "staging" });
    expect(deps.initOperatorClient).toHaveBeenCalledWith(
      testProfileToken("staging"),
      platformConfig,
    );
  });

  test("rejects an explicitly empty profile instead of falling back", async () => {
    platformLoginForTest();
    const deps = fakeCliDeps();

    await expect(listWorkspacesWith(deps, { profile: "" })).rejects.toThrow(
      /^Profile must not be empty$/,
    );
    expect(deps.initOperatorClient).not.toHaveBeenCalled();
  });
});

describe("listWorkspacesWithExpiry", () => {
  aroundEach(async (runTest) => {
    platformLoginForTest();
    vi.clearAllMocks();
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
    return { client, deps: fakeCliDeps({ client }) };
  }

  test("distinguishes a recorded expiry from none, an unwritable value, and a failed read", async () => {
    const expiresAt = new Date("2030-01-01T00:00:00.000Z");
    const { deps } = stubClient({
      "trn:v1:workspace:ws-expiring": { [expiresAtLabelKey]: encodeExpiresAt(expiresAt) },
      "trn:v1:workspace:ws-broken": { [expiresAtLabelKey]: "not-an-expiry" },
    });

    const { items: workspaces } = await listWorkspacesWithExpiry(deps);

    expect(workspaces.map(({ name, expiresAt: reported }) => [name, reported])).toEqual([
      ["expiring", expiresAt.toISOString()],
      ["bare", null],
      ["broken", "invalid"],
      ["unreadable", "unavailable"],
    ]);
  });

  test("reports more workspaces beyond the limit without reading the extra one's expiry", async () => {
    const { client, deps } = stubClient({});

    const listed = await listWorkspacesWithExpiry(deps, { limit: 2 });

    expect(listed.truncated).toBe(true);
    expect(listed.items.map(({ name }) => name)).toEqual(["expiring", "bare"]);
    expect(client.getMetadata).toHaveBeenCalledTimes(2);
  });
});
