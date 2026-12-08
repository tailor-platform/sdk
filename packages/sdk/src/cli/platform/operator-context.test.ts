import { describe, expect, test } from "vitest";
import { fakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { loadOperatorWorkspaceContext } from "./operator-context";

describe("loadOperatorWorkspaceContext", () => {
  test("loads the token, client, and workspace in order", async () => {
    const client = mockOperatorClient({ getWorkspace: {} });
    const deps = fakeCliDeps({ client, workspaceId: "workspace-id", accessToken: "access-token" });

    await expect(
      loadOperatorWorkspaceContext(deps, {
        profile: "development",
        workspaceId: "requested-workspace-id",
        clientOptions: { createsPlannedResources: true },
      }),
    ).resolves.toEqual({ client, workspaceId: "workspace-id" });

    expect(deps.loadAccessToken).toHaveBeenCalledWith({ profile: "development" });
    expect(deps.initOperatorClient).toHaveBeenCalledWith("access-token", undefined, {
      createsPlannedResources: true,
    });
    expect(deps.loadWorkspaceId).toHaveBeenCalledWith({
      profile: "development",
      workspaceId: "requested-workspace-id",
    });
    expect(deps.loadAccessToken.mock.invocationCallOrder[0]).toBeLessThan(
      deps.initOperatorClient.mock.invocationCallOrder[0]!,
    );
    expect(deps.initOperatorClient.mock.invocationCallOrder[0]).toBeLessThan(
      deps.loadWorkspaceId.mock.invocationCallOrder[0]!,
    );
  });
});
