import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError } from "@connectrpc/connect";
import { aroundEach, describe, expect, test } from "vitest";
import { fakeCliDeps, type FakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest, testWorkspaceId } from "#/cli/test-helpers/platform-login";
import { omitUndefined } from "#/utils/omit-undefined";
import { getFunctionRegistryWith } from "./get";

function createClient() {
  return mockOperatorClient({ getFunctionRegistry: {} });
}

describe("getFunctionRegistry", () => {
  let client: ReturnType<typeof createClient>;
  let deps: FakeCliDeps;

  aroundEach(async (runTest) => {
    platformLoginForTest({ workspaceId: testWorkspaceId });
    client = createClient();
    deps = fakeCliDeps({ client });
    await runTest();
  });

  test("returns transformed FunctionRegistryInfo on success", async () => {
    const createdAt = new Date("2026-01-01T00:00:00Z");
    const updatedAt = new Date("2026-02-01T00:00:00Z");
    client.getFunctionRegistry.mockResolvedValue({
      function: {
        name: "my-fn",
        description: "desc",
        sizeBytes: 1024n,
        contentHash: "abc123",
        createdAt: timestampFromDate(createdAt),
        updatedAt: timestampFromDate(updatedAt),
      },
    });

    const info = await getFunctionRegistryWith(deps, { name: "my-fn" });

    expect(info).toEqual({
      name: "my-fn",
      description: "desc",
      sizeBytes: "1024",
      contentHash: "abc123",
      createdAt,
      updatedAt,
    });
    expect(client.getFunctionRegistry).toHaveBeenCalledWith({
      workspaceId: testWorkspaceId,
      name: "my-fn",
    });
  });

  test("throws friendly message when ConnectError NotFound is raised", async () => {
    client.getFunctionRegistry.mockRejectedValue(new ConnectError("gone", Code.NotFound));

    await expect(getFunctionRegistryWith(deps, { name: "missing" })).rejects.toThrow(
      'Function registry "missing" not found.',
    );
  });

  test("throws not-found when response.function is missing", async () => {
    client.getFunctionRegistry.mockResolvedValue(omitUndefined({ function: undefined }));

    await expect(getFunctionRegistryWith(deps, { name: "ghost" })).rejects.toThrow(
      'Function registry "ghost" not found.',
    );
  });
});
