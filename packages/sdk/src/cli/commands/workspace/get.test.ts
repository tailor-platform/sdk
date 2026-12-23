import { Code, ConnectError } from "@connectrpc/connect";
import { describe, expect, test } from "vitest";
import { errorToJson } from "#/cli/errors/error-json";
import { collectWarnings } from "#/cli/errors/warnings";
import { fakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { neverAnswers } from "#/cli/test-helpers/deadline-read";
import { mockOperatorClient, type OperatorClientMocks } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest } from "#/cli/test-helpers/platform-login";
import { encodeExpiresAt, expiresAtLabelKey } from "#/cli/workspace/expiry";
import { getWorkspaceWith } from "./get";
import type { CallOptions } from "@connectrpc/connect";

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

  test("rejects with the documented code when the Platform does not find the workspace", async () => {
    platformLoginForTest();
    const client = mockOperatorClient({
      getWorkspace: () => Promise.reject(new ConnectError("workspace not found", Code.NotFound)),
    });

    await expect(getWorkspaceWith(fakeCliDeps({ client }), { workspaceId })).rejects.toMatchObject({
      code: "WORKSPACE_NOT_FOUND",
      message: `Workspace "${workspaceId}" not found.`,
      context: { workspaceId },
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

  test.each(["getOrganizationFolder", "getMetadata"] as const)(
    "rejects with the signal's reason, warning of nothing, when it aborts while %s is in flight",
    async (silent) => {
      const controller = new AbortController();
      const reason = new Error("stopped");
      const sent = Promise.withResolvers<void>();
      const answer = (_request: unknown, options?: CallOptions) => {
        sent.resolve();
        return neverAnswers(options?.signal);
      };
      const client = mockOperatorClient({
        getWorkspace: {
          workspace: {
            id: workspaceId,
            name: "ws",
            region: "us-west",
            organizationId: "org-1",
            folderId: "folder-1",
          },
        },
        getOrganizationFolder:
          silent === "getOrganizationFolder" ? answer : { folder: { name: "folder" } },
        getMetadata: silent === "getMetadata" ? answer : { metadata: { labels: {} } },
      });
      platformLoginForTest();

      const call = collectWarnings(() =>
        getWorkspaceWith(fakeCliDeps({ client }), { workspaceId, signal: controller.signal }),
      );
      await sent.promise;
      controller.abort(reason);

      await expect(call).rejects.toBe(reason);
      expect(errorToJson(reason).error.context).toBeUndefined();
    },
  );
});
