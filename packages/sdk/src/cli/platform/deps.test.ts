import { describe, expect, test, vi } from "vitest";
import { fakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { initOperatorClient } from "./client";
import { loadAccessToken, loadWorkspaceId } from "./context";
import { cliDeps, defaultCliDeps } from "./deps";

const client = vi.hoisted(() => ({}));

vi.mock("./context", () => ({
  loadAccessToken: vi.fn(async () => "stored-token"),
  loadWorkspaceId: vi.fn(async () => "workspace-1"),
}));
vi.mock("./client", () => ({ initOperatorClient: vi.fn(async () => client) }));

describe("cliDeps", () => {
  test("returns the deps the command was run with", () => {
    const deps = fakeCliDeps({ workspaceId: "workspace-1" });

    expect(cliDeps({ $deps: deps })).toBe(deps);
  });

  test("fails when the command was run without deps", () => {
    expect(() => cliDeps({})).toThrow(
      "The command was run without CLI deps; pass `deps` to runMain or runCommand.",
    );
  });
});

describe("defaultCliDeps", () => {
  test("loads the access token with the real loader", async () => {
    await expect(defaultCliDeps.loadAccessToken({ profile: "dev" })).resolves.toBe("stored-token");
    expect(loadAccessToken).toHaveBeenCalledWith({ profile: "dev" });
  });

  test("creates the client with the real factory", async () => {
    const options = { createsPlannedResources: true };

    await expect(defaultCliDeps.initOperatorClient("token", undefined, options)).resolves.toBe(
      client,
    );
    expect(initOperatorClient).toHaveBeenCalledWith("token", undefined, options);
  });

  test("loads the workspace ID with the real loader", async () => {
    await expect(
      defaultCliDeps.loadWorkspaceId({ profile: "dev", workspaceId: undefined }),
    ).resolves.toBe("workspace-1");
    expect(loadWorkspaceId).toHaveBeenCalledWith({ profile: "dev", workspaceId: undefined });
  });
});
