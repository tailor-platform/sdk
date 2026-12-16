import { describe, expect, test, vi } from "vitest";
import { fakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { tempPlatformConfigDirForTest } from "#/cli/test-helpers/platform-config-dir";
import {
  platformLoginForTest,
  testProfileToken,
  testWorkspaceId,
} from "#/cli/test-helpers/platform-login";
import { loadAccessToken } from "./context";
import { loadOperatorWorkspaceContext } from "./operator-context";
import type * as ContextModule from "./context";

vi.mock("./context", async (importOriginal) => {
  const actual = await importOriginal<typeof ContextModule>();
  return { ...actual, loadAccessToken: vi.fn(actual.loadAccessToken) };
});

const requestedWorkspaceId = "99999999-8888-4777-8666-555555555555";

describe("loadOperatorWorkspaceContext", () => {
  test("creates the client with the profile's token and returns the requested workspace", async () => {
    platformLoginForTest({ profiles: { development: { workspaceId: testWorkspaceId } } });
    const client = mockOperatorClient({});
    const deps = fakeCliDeps({ client });

    await expect(
      loadOperatorWorkspaceContext(deps, {
        profile: "development",
        workspaceId: requestedWorkspaceId,
        clientOptions: { createsPlannedResources: true },
      }),
    ).resolves.toEqual({ client, workspaceId: requestedWorkspaceId });

    expect(deps.initOperatorClient).toHaveBeenCalledWith(
      testProfileToken("development"),
      undefined,
      {
        createsPlannedResources: true,
      },
    );
  });

  test("hands its signal to the login token load, which waits for a refresh", async () => {
    platformLoginForTest({ profiles: { development: { workspaceId: testWorkspaceId } } });
    const { signal } = new AbortController();

    await loadOperatorWorkspaceContext(fakeCliDeps({ client: mockOperatorClient({}) }), {
      profile: "development",
      signal,
    });

    expect(loadAccessToken).toHaveBeenCalledWith({ profile: "development", signal });
  });

  test("returns the profile's workspace when none is requested", async () => {
    platformLoginForTest({ profiles: { development: { workspaceId: testWorkspaceId } } });
    const client = mockOperatorClient({});

    await expect(
      loadOperatorWorkspaceContext(fakeCliDeps({ client }), { profile: "development" }),
    ).resolves.toEqual({ client, workspaceId: testWorkspaceId });
  });

  test("reports a missing login before an invalid workspace ID", async () => {
    tempPlatformConfigDirForTest();
    const deps = fakeCliDeps({ client: mockOperatorClient({}) });

    await expect(
      loadOperatorWorkspaceContext(deps, { workspaceId: "not-a-workspace-id" }),
    ).rejects.toMatchObject({ code: "AUTH_TOKEN_NOT_FOUND" });
    expect(deps.initOperatorClient).not.toHaveBeenCalled();
  });
});
