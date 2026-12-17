import { describe, expect, test } from "vitest";
import { fakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { neverAnswers } from "#/cli/test-helpers/deadline-read";
import { mockOperatorClient, type OperatorClientMocks } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest } from "#/cli/test-helpers/platform-login";
import { encodeExpiresAt, expiresAtLabelKey } from "#/cli/workspace/expiry";
import { getWorkspaceWith } from "./get";

const workspaceId = "12345678-1234-4abc-8def-123456789012";

describe("getWorkspace", () => {
  function stubDeps(getMetadata: OperatorClientMocks<"getMetadata">["getMetadata"]) {
    const client = mockOperatorClient({
      getWorkspace: {
        workspace: { id: workspaceId, name: "ws", region: "us-west", organizationId: "org-1" },
      },
      getMetadata,
    });
    platformLoginForTest();
    return fakeCliDeps({ client });
  }

  test("reports the recorded expiry", async () => {
    const expiresAt = new Date("2030-01-01T00:00:00.000Z");
    const deps = stubDeps({
      metadata: { labels: { [expiresAtLabelKey]: encodeExpiresAt(expiresAt) } },
    });

    await expect(getWorkspaceWith(deps, { workspaceId })).resolves.toMatchObject({
      expiresAt: expiresAt.toISOString(),
    });
  });

  test("reports no expiry as null, not as unavailable", async () => {
    const deps = stubDeps({ metadata: { labels: {} } });

    await expect(getWorkspaceWith(deps, { workspaceId })).resolves.toMatchObject({
      expiresAt: null,
    });
  });

  test("reports a failed read as unavailable rather than as no expiry", async () => {
    const deps = stubDeps(() => Promise.reject(new Error("permission denied")));

    await expect(getWorkspaceWith(deps, { workspaceId })).resolves.toMatchObject({
      expiresAt: "unavailable",
    });
  });

  test("rejects with the signal's reason when it aborts during the expiry read", async () => {
    const controller = new AbortController();
    const sent = Promise.withResolvers<void>();
    const deps = stubDeps((_request, options) => {
      sent.resolve();
      return neverAnswers(options?.signal);
    });

    const call = getWorkspaceWith(deps, { workspaceId, signal: controller.signal });
    await sent.promise;
    controller.abort("stopped");

    await expect(call).rejects.toBe("stopped");
  });
});
