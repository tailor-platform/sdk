import { Code, ConnectError } from "@connectrpc/connect";
import { PageDirection } from "@tailor-platform/tailor-proto/resource_pb";
import { aroundEach, describe, expect, test } from "vitest";
import { fakeCliDeps, type FakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest, testWorkspaceId } from "#/cli/test-helpers/platform-login";
import { listFunctionRegistriesWith } from "./list";
import type { MessageInitShape } from "@bufbuild/protobuf";
import type { FunctionRegistrySchema } from "@tailor-platform/tailor-proto/function_registry_pb";

function fakeRegistry(name: string): MessageInitShape<typeof FunctionRegistrySchema> {
  return {
    name,
    description: "",
    sizeBytes: 0n,
    contentHash: "",
  };
}

function createClient() {
  return mockOperatorClient({ listFunctionRegistries: {} });
}

describe("listFunctionRegistries", () => {
  let client: ReturnType<typeof createClient>;
  let deps: FakeCliDeps;

  aroundEach(async (runTest) => {
    platformLoginForTest({ workspaceId: testWorkspaceId });
    client = createClient();
    deps = fakeCliDeps({ client });
    await runTest();
  });

  test.each([
    { order: "asc" as const, pageDirection: PageDirection.ASC },
    { order: "desc" as const, pageDirection: PageDirection.DESC },
    { order: undefined, pageDirection: undefined },
  ])(
    "passes pageDirection=$pageDirection when order is $order",
    async ({ order, pageDirection }) => {
      client.listFunctionRegistries.mockResolvedValue({
        functions: [fakeRegistry("a")],
        nextPageToken: "",
      });

      await listFunctionRegistriesWith(deps, { order });

      expect(client.listFunctionRegistries).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: testWorkspaceId,
          sortBy: "updated_at",
          ...(pageDirection !== undefined && { pageDirection }),
        }),
      );
      expect(
        Object.hasOwn(client.listFunctionRegistries.mock.lastCall?.[0] ?? {}, "pageDirection"),
      ).toBe(pageDirection !== undefined);
    },
  );

  test("enforces limit across paginated calls", async () => {
    client.listFunctionRegistries
      .mockResolvedValueOnce({
        functions: [fakeRegistry("a"), fakeRegistry("b")],
        nextPageToken: "tok1",
      })
      .mockResolvedValueOnce({
        functions: [fakeRegistry("c"), fakeRegistry("d")],
        nextPageToken: "tok2",
      });

    const result = await listFunctionRegistriesWith(deps, { limit: 3 });

    expect(result).toHaveLength(3);
    expect(result.map((r) => r.name)).toEqual(["a", "b", "c"]);
  });

  test("returns empty list when server raises ConnectError NotFound", async () => {
    client.listFunctionRegistries.mockRejectedValue(new ConnectError("missing", Code.NotFound));

    const result = await listFunctionRegistriesWith(deps, {});

    expect(result).toEqual([]);
  });

  test("propagates non-NotFound errors", async () => {
    client.listFunctionRegistries.mockRejectedValue(new ConnectError("boom", Code.Internal));

    await expect(listFunctionRegistriesWith(deps, {})).rejects.toThrow(ConnectError);
  });
});
