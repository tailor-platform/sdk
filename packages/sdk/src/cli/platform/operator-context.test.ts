import { describe, expect, test, vi } from "vitest";
import { fakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { neverAnswers } from "#/cli/test-helpers/deadline-read";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { tempPlatformConfigDirForTest } from "#/cli/test-helpers/platform-config-dir";
import {
  platformLoginForTest,
  testProfileToken,
  testWorkspaceId,
} from "#/cli/test-helpers/platform-login";
import { withCallSignal } from "./call-signal";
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

  test("binds the client to its call, whose signal also stops the token load", async () => {
    platformLoginForTest({ profiles: { development: { workspaceId: testWorkspaceId } } });
    const controller = new AbortController();
    const sent = Promise.withResolvers<void>();
    const client = mockOperatorClient({
      getWorkspace: (_request, options) => {
        sent.resolve();
        return neverAnswers(options?.signal);
      },
    });

    const call = withCallSignal(controller.signal, async (scope) => {
      const context = await loadOperatorWorkspaceContext(fakeCliDeps({ client }), {
        profile: "development",
        call: scope,
      });
      return await context.client.getWorkspace({ workspaceId: context.workspaceId });
    });
    await sent.promise;
    controller.abort("stopped");

    await expect(call).rejects.toBe("stopped");
    expect(loadAccessToken).toHaveBeenCalledWith({
      profile: "development",
      signal: controller.signal,
    });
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
