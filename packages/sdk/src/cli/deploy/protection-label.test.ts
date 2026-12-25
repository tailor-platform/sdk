import { describe, expect, test } from "vitest";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { fetchProtectedResources, protectedResources } from "./protection-label";

const workspaceId = "12345678-1234-4abc-8def-123456789abc";
const trn = (path: string) => `trn:v1:workspace:${workspaceId}:${path}`;

test.for([
  { path: "tailordb:main", has: false, covers: false, within: 1 },
  { path: "tailordb:main:type:Ord", has: false, covers: false, within: 0 },
  { path: "tailordb:main:type:Order", has: true, covers: true, within: 1 },
  { path: "tailordb:main:type:Order:gql_permission", has: false, covers: true, within: 0 },
  { path: "tailordb:main:type:OrderLine", has: false, covers: false, within: 0 },
])("looks up $path beside the labelled table Order", ({ path, has, covers, within }) => {
  const order = trn("tailordb:main:type:Order");
  const protection = protectedResources([order]);

  expect(protection.has(path)).toBe(has);
  expect(protection.covers(path)).toBe(covers);
  expect(protection.within(path)).toEqual(within ? [order] : []);
});

describe("fetchProtectedResources", () => {
  test("reads every page of the resources that carry the label", async () => {
    const client = mockOperatorClient({
      listMetadata: async ({ pageToken }) =>
        pageToken
          ? { results: [{ trn: trn("executor:second") }] }
          : { results: [{ trn: trn("executor:first") }], nextPageToken: "next" },
    });

    const protection = await fetchProtectedResources(client, workspaceId.toUpperCase());

    expect(protection.covers("executor:first")).toBe(true);
    expect(protection.covers("executor:second")).toBe(true);
    expect(client.listMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: workspaceId.toUpperCase(),
        labels: { "sdk-keep": "true" },
      }),
    );
  });
});
