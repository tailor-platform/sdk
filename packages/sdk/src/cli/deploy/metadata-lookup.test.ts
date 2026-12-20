import { describe, expect, test } from "vitest";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { createMetadataLookupClient } from "./metadata-lookup";
import { fetchExistingResourcesWithLabels } from "./owned-resource";
import type { MessageInitShape } from "@bufbuild/protobuf";
import type { ListMetadataResultSchema } from "@tailor-platform/tailor-proto/metadata_pb";

const workspaceId = "0191b0f4-1c4e-7d3a-9f2b-8c5a4e6d7b81";

describe("createMetadataLookupClient", () => {
  test("loads the resources a workspace config manages by its mark", async () => {
    const client = mockOperatorClient({
      listMetadata: {
        results: [{ trn: "trn:managed", metadata: { labels: { "sdk-managed": "workspace" } } }],
        nextPageToken: "",
      },
      getMetadata: { metadata: { labels: {} } },
    });

    const lookup = await createMetadataLookupClient({
      client,
      workspaceId,
      owners: [{ kind: "workspace" }],
    });

    await expect(lookup.getMetadata({ trn: "trn:managed" })).resolves.toMatchObject({
      metadata: { labels: { "sdk-managed": "workspace" } },
    });
    expect(client.getMetadata).not.toHaveBeenCalled();
    expect(client.listMetadata.mock.calls.map(([request]) => request.labels)).toEqual([
      { "sdk-managed": "workspace" },
    ]);
  });

  test("loads name and id matches through independently paginated ListMetadata queries", async () => {
    const client = mockOperatorClient({
      listMetadata: async (request) => {
        const filter = Object.entries(request.labels ?? {})[0]?.join(":");
        if (filter === "sdk-name:billing" && !request.pageToken) {
          return {
            results: [
              {
                trn: "trn:name-page-1",
                metadata: { labels: { "sdk-name": "billing" } },
              },
            ],
            nextPageToken: "name-page-2",
          };
        }
        if (filter === "sdk-name:billing") {
          return {
            results: [
              {
                trn: "trn:name-page-2",
                metadata: {
                  labels: { "sdk-name": "billing", "sdk-app-id": "app-other-id" },
                },
              },
            ],
            nextPageToken: "",
          };
        }
        if (filter === "sdk-app-id:app-billing-id") {
          return {
            results: [
              {
                trn: "trn:renamed",
                metadata: {
                  labels: { "sdk-name": "old-billing", "sdk-app-id": "app-billing-id" },
                },
              },
            ],
            nextPageToken: "",
          };
        }
        return { results: [], nextPageToken: "" };
      },
      getMetadata: { metadata: { labels: { "sdk-name": "other-app" } } },
    });

    const lookup = await createMetadataLookupClient({
      client,
      workspaceId,
      owners: [
        { kind: "application", name: "billing", id: "billing-id" },
        { kind: "application", name: "billing", id: "billing-id" },
      ],
    });

    await expect(lookup.getMetadata({ trn: "trn:name-page-1" })).resolves.toMatchObject({
      metadata: { labels: { "sdk-name": "billing" } },
    });
    await expect(lookup.getMetadata({ trn: "trn:renamed" })).resolves.toMatchObject({
      metadata: { labels: { "sdk-app-id": "app-billing-id" } },
    });
    expect(client.getMetadata).not.toHaveBeenCalled();
    expect(client.listMetadata).toHaveBeenCalledTimes(3);
    expect(client.listMetadata.mock.calls.map(([request]) => request)).toEqual([
      {
        workspaceId,
        labels: { "sdk-name": "billing" },
        pageToken: "",
        pageSize: 1000,
      },
      {
        workspaceId,
        labels: { "sdk-app-id": "app-billing-id" },
        pageToken: "",
        pageSize: 1000,
      },
      {
        workspaceId,
        labels: { "sdk-name": "billing" },
        pageToken: "name-page-2",
        pageSize: 1000,
      },
    ]);
  });

  test("lists by the id label deploy writes when the application id is in uppercase", async () => {
    const appId = "0191b0f4-1c4e-7d3a-9f2b-8c5a4e6d7b82";
    const client = mockOperatorClient({
      listMetadata: { results: [], nextPageToken: "" },
      getMetadata: { metadata: { labels: {} } },
    });

    await createMetadataLookupClient({
      client,
      workspaceId,
      owners: [{ kind: "application", name: "billing", id: appId.toUpperCase() }],
    });

    expect(client.listMetadata.mock.calls.map(([request]) => request.labels)).toEqual([
      { "sdk-name": "billing" },
      { "sdk-app-id": `app-${appId}` },
    ]);
  });

  test("memoizes GetMetadata fallbacks without classifying ListMetadata misses", async () => {
    const client = mockOperatorClient({
      listMetadata: { results: [], nextPageToken: "" },
      getMetadata: { metadata: { labels: { "sdk-name": "other-app", custom: "keep" } } },
    });
    const lookup = await createMetadataLookupClient({
      client,
      workspaceId,
      owners: [{ kind: "application", name: "billing", id: "billing-id" }],
    });

    const [first, second] = await Promise.all([
      lookup.getMetadata({ trn: "trn:other" }),
      lookup.getMetadata({ trn: "trn:other" }),
    ]);

    expect(first).toEqual(second);
    expect(first).toMatchObject({
      metadata: { labels: { "sdk-name": "other-app", custom: "keep" } },
    });
    expect(client.getMetadata).toHaveBeenCalledTimes(1);
  });

  test("replaces 47 ownership GetMetadata calls with one app-scoped list", async () => {
    const resources = Array.from({ length: 47 }, (_, index) => ({ name: `resource-${index}` }));
    const client = mockOperatorClient({
      getMetadata: async (request) => ({
        metadata: { labels: { "sdk-name": "billing", trn: request.trn ?? "" } },
      }),
      listMetadata: {
        results: resources.map(({ name }): MessageInitShape<typeof ListMetadataResultSchema> => ({
          trn: `trn:${name}`,
          metadata: { labels: { "sdk-name": "billing" } },
        })),
        nextPageToken: "",
      },
    });
    interface GetNameResource {
      name: string;
    }
    const params = {
      fetchPage: async () => [resources, ""] as [typeof resources, string],
      getName: (resource: GetNameResource) => resource.name,
      getTrn: (name: string) => `trn:${name}`,
    };

    await fetchExistingResourcesWithLabels({ client, ...params });
    const baselineGetCount = client.getMetadata.mock.calls.length;
    expect(baselineGetCount).toBe(47);

    client.getMetadata.mockClear();
    const lookup = await createMetadataLookupClient({
      client,
      workspaceId,
      owners: [{ kind: "application", name: "billing", id: undefined }],
    });
    await fetchExistingResourcesWithLabels({ client: lookup, ...params });

    expect(client.getMetadata).not.toHaveBeenCalled();
    expect(client.listMetadata).toHaveBeenCalledTimes(1);
  });
});
