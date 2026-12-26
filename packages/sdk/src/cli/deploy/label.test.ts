import * as fs from "node:fs";
import { create, createRegistry } from "@bufbuild/protobuf";
import { usedTypes } from "@bufbuild/protobuf/reflect";
import { createValidator } from "@bufbuild/protovalidate";
import { ViolationsSchema } from "@bufbuild/protovalidate/gen/buf/validate/validate_pb.js";
import { Code, ConnectError } from "@connectrpc/connect";
import { SetMetadataRequestSchema } from "@tailor-platform/tailor-proto/metadata_pb";
import * as path from "pathe";
import { describe, expect, test, vi } from "vitest";
import { errorToJson } from "#/cli/errors/error-json";
import { CLIError } from "#/cli/errors/errors";
import { deployLockLostError } from "#/cli/platform/deploy-lock-lease";
import { createConcurrencyProbe } from "#/cli/test-helpers/concurrency-probe";
import { mockOperatorClient, withSendGate } from "#/cli/test-helpers/operator-client";
import { listSourceFiles } from "#/cli/test-helpers/source-files";
import { AppConfigSchema } from "#/parser/app-config/schema";
import {
  addDependencyRecords,
  buildMetaRequest,
  hasMatchingSdkVersion,
  isOwnedBy,
  isOwnedByApp,
  labelCountViolation,
  labelRefreshOf,
  resolverTrn,
  resourceTrn,
  tailorDBTypeTrn,
  withExtraLabels,
  withMetadataWriteBatch,
  writeMetadataLabels,
  writeMetadataLabelsDirect,
  writeMetadataLabelsDroppingOnAppLabels,
} from "./label";
import { deployCall, deployStep, withDeploySignal } from "./signal";
import { bulkLabelCountRejection, labelCountRejection } from "./test-helpers/label-count-rejection";
import type { DeployOwner, MetadataLabelClient } from "./label";

function appOwner(name: string, id?: string): DeployOwner {
  return { kind: "application", name, id };
}

describe("isOwnedByApp", () => {
  test("returns false when labels are undefined", () => {
    expect(isOwnedByApp(undefined, "my-app", "id-1")).toBe(false);
  });

  test("returns true when sdk-app-id matches the provided id with app- prefix applied", () => {
    const labels = { "sdk-app-id": "app-id-1", "sdk-name": "different-name" };
    expect(isOwnedByApp(labels, "my-app", "id-1")).toBe(true);
  });

  test("returns false when sdk-app-id mismatches even if name matches", () => {
    const labels = { "sdk-app-id": "app-id-2", "sdk-name": "my-app" };
    expect(isOwnedByApp(labels, "my-app", "id-1")).toBe(false);
  });

  test("falls back to sdk-name when no app id is provided", () => {
    const labels = { "sdk-name": "my-app" };
    expect(isOwnedByApp(labels, "my-app", undefined)).toBe(true);
  });

  test("falls back to sdk-name when label has no sdk-app-id", () => {
    const labels = { "sdk-name": "my-app" };
    expect(isOwnedByApp(labels, "my-app", "id-1")).toBe(true);
  });

  test("returns false when neither id nor name matches", () => {
    const labels = { "sdk-name": "other-app", "sdk-app-id": "app-id-2" };
    expect(isOwnedByApp(labels, "my-app", "id-1")).toBe(false);
  });
});

describe("hasMatchingSdkVersion", () => {
  test("returns true when both labels carry the same sdk-version", () => {
    expect(hasMatchingSdkVersion({ "sdk-version": "v1-0-0" }, { "sdk-version": "v1-0-0" })).toBe(
      true,
    );
  });

  test("returns false when sdk-version differs", () => {
    expect(hasMatchingSdkVersion({ "sdk-version": "v1-0-0" }, { "sdk-version": "v1-1-0" })).toBe(
      false,
    );
  });

  test("returns false when one side is missing the label", () => {
    expect(hasMatchingSdkVersion(undefined, { "sdk-version": "v1-0-0" })).toBe(false);
    expect(hasMatchingSdkVersion({ "sdk-version": "v1-0-0" }, undefined)).toBe(false);
  });
});

describe("isOwnedBy", () => {
  test.each<{
    case: string;
    labels: Record<string, string> | undefined;
    owner: DeployOwner;
    owned: boolean;
  }>([
    {
      case: "workspace mark, workspace owner",
      labels: { "sdk-managed": "workspace" },
      owner: { kind: "workspace" },
      owned: true,
    },
    {
      case: "application labels, workspace owner",
      labels: { "sdk-name": "my-app", "sdk-app-id": "app-id-1" },
      owner: { kind: "workspace" },
      owned: false,
    },
    {
      case: "no labels, workspace owner",
      labels: undefined,
      owner: { kind: "workspace" },
      owned: false,
    },
    {
      case: "application id, application owner",
      labels: { "sdk-app-id": "app-id-1" },
      owner: appOwner("my-app", "id-1"),
      owned: true,
    },
    {
      case: "workspace mark, application owner",
      labels: { "sdk-managed": "workspace" },
      owner: appOwner("my-app", "id-1"),
      owned: false,
    },
  ])("$case: $owned", ({ labels, owner, owned }) => {
    expect(isOwnedBy(labels, owner)).toBe(owned);
  });
});

describe("labelRefreshOf", () => {
  const stored = { "sdk-name": "my-app", "sdk-version": "v1-0-0", owner: "team-a" };

  describe("for the applications that list a workspace resource", () => {
    const workspaceWrite = (onApps: string[]) =>
      buildMetaRequest({ trn: "trn:a", owner: { kind: "workspace" }, onApps });
    const storedFor = async (onApps: string[]) => ({ ...(await workspaceWrite(onApps)).labels });

    test("plans no refresh when the stored sdk-on-app labels name the same applications", async () => {
      expect(
        labelRefreshOf(await storedFor(["shop", "admin"]), await workspaceWrite(["admin", "shop"])),
      ).toEqual({});
    });

    test.each([
      { case: "an application starts listing it", stored: ["shop"], listing: ["shop", "admin"] },
      { case: "an application stops listing it", stored: ["shop", "admin"], listing: ["shop"] },
    ])("plans a refresh with the new labels when $case", async ({ stored: before, listing }) => {
      const write = await workspaceWrite(listing);
      expect(labelRefreshOf(await storedFor(before), write)).toEqual({ labelRefresh: write });
    });
  });

  test("plans no refresh when every label to set is stored and no label to remove is", () => {
    expect(
      labelRefreshOf(stored, {
        trn: "trn:a",
        labels: { "sdk-name": "my-app", "sdk-version": "v1-0-0" },
        remove: ["sdk-app-id"],
      }),
    ).toEqual({});
  });

  test.each<{ case: string; labels: Record<string, string>; remove: string[] }>([
    { case: "a label to set has another value", labels: { "sdk-name": "renamed" }, remove: [] },
    { case: "a label to set is missing", labels: { "sdk-app-id": "app-id-1" }, remove: [] },
    { case: "a label to remove is stored", labels: {}, remove: ["owner"] },
  ])("plans the write as the refresh when $case", ({ labels, remove }) => {
    const write = { trn: "trn:a", labels, remove };
    expect(labelRefreshOf(stored, write)).toEqual({ labelRefresh: write });
  });

  test("plans a refresh when the only stale label is one a prefix removes", () => {
    const write = {
      trn: "trn:a",
      labels: { "sdk-managed": "workspace" },
      removePrefixes: ["sdk-on-app-"],
    };
    expect(labelRefreshOf({ "sdk-managed": "workspace", "sdk-on-app-old": "" }, write)).toEqual({
      labelRefresh: write,
    });
  });

  test("plans no refresh for a prefixed label the write itself sets", () => {
    const write = {
      trn: "trn:a",
      labels: { "sdk-on-app-shop": "" },
      removePrefixes: ["sdk-on-app-"],
    };
    expect(labelRefreshOf({ "sdk-on-app-shop": "" }, write)).toEqual({});
  });

  test("plans a refresh for a resource without labels", () => {
    const write = { trn: "trn:a", labels: { "sdk-name": "my-app" } };
    expect(labelRefreshOf(undefined, write)).toEqual({ labelRefresh: write });
  });
});

describe("addDependencyRecords", () => {
  const params = {
    key: "workflow:nightly",
    dependentApps: new Map([
      [
        "workflow:nightly",
        new Map([["11111111-1111-4111-8111-111111111111", "publish-events" as const]]),
      ],
    ]),
    runAppIds: new Set(["11111111-1111-4111-8111-111111111111"]),
    pinned: false,
  };

  test("records the dependents of an application config", () => {
    const write = addDependencyRecords({ trn: "trn:x" }, { ...params, owner: appOwner("my-app") });
    expect(write.dependencies).toHaveLength(1);
  });

  test("records none for a workspace config, whose deploy has no other config", () => {
    const write = addDependencyRecords(
      { trn: "trn:x" },
      { ...params, owner: { kind: "workspace" } },
    );
    expect(write.dependencies).toBeUndefined();
  });
});

describe("buildMetaRequest", () => {
  function createClient(labels: Record<string, string>) {
    return mockOperatorClient({ getMetadata: { metadata: { labels } }, setMetadata: {} });
  }

  test("drops an app id left over from a previous deploy when the config has none", async () => {
    // sdk-app-id decides ownership on its own, so a stale one left in place
    // makes every later deploy ask to re-tag the resource again.
    const client = createClient({
      "sdk-app-id": "app-id-1",
      "sdk-name": "my-app",
      "sdk-version": "v1-0-0",
      team: "billing",
    });

    const write = await buildMetaRequest({ trn: "trn:x", owner: appOwner("my-app") });
    await writeMetadataLabels(client, write);

    const written = client.setMetadata.mock.calls[0]?.[0].labels;
    expect(written).not.toHaveProperty("sdk-app-id");
    expect(written).toMatchObject({ "sdk-name": "my-app", team: "billing" });
  });

  test("replaces an app id from a previous deploy with the current one", async () => {
    const client = createClient({ "sdk-app-id": "app-id-1", "sdk-name": "my-app" });

    const write = await buildMetaRequest({ trn: "trn:x", owner: appOwner("my-app", "id-2") });
    await writeMetadataLabels(client, write);

    expect(client.setMetadata.mock.calls[0]?.[0].labels).toMatchObject({
      "sdk-app-id": "app-id-2",
    });
  });

  test("writes config metadata alongside the SDK labels", async () => {
    const client = createClient({ "sdk-name": "my-app", team: "billing" });

    const write = withExtraLabels(
      await buildMetaRequest({ trn: "trn:x", owner: appOwner("my-app", "id-1") }),
      { "erp-kit-version": "v1-2-3", tier: "gold" },
    );
    await writeMetadataLabels(client, write);

    expect(client.setMetadata.mock.calls[0]?.[0].labels).toMatchObject({
      "sdk-name": "my-app",
      "sdk-app-id": "app-id-1",
      "erp-kit-version": "v1-2-3",
      tier: "gold",
      team: "billing",
    });
  });

  test("labels a workspace resource with each application that lists it, dropping the others", async () => {
    const client = createClient({
      "sdk-managed": "workspace",
      "sdk-on-app-gone": "",
      "sdk-on-app-shop": "",
      team: "billing",
    });

    await writeMetadataLabels(
      client,
      await buildMetaRequest({
        trn: "trn:x",
        owner: { kind: "workspace" },
        onApps: ["shop", "admin"],
      }),
    );

    const written = client.setMetadata.mock.calls[0]?.[0].labels;
    expect(written).toMatchObject({
      "sdk-managed": "workspace",
      "sdk-on-app-shop": "",
      "sdk-on-app-admin": "",
      team: "billing",
    });
    expect(written).not.toHaveProperty("sdk-on-app-gone");
  });

  test("drops the workspace labels of a resource an application takes back", async () => {
    const client = createClient({
      "sdk-managed": "workspace",
      "sdk-on-app-shop": "",
      "sdk-version": "v1-0-0",
      "sdk-keep": "true",
      team: "billing",
    });

    await writeMetadataLabels(
      client,
      await buildMetaRequest({ trn: "trn:x", owner: appOwner("my-app", "id-1") }),
    );

    const written = client.setMetadata.mock.calls[0]?.[0].labels;
    expect(written).not.toHaveProperty("sdk-managed");
    expect(written).not.toHaveProperty("sdk-on-app-shop");
    expect(written).toMatchObject({
      "sdk-name": "my-app",
      "sdk-app-id": "app-id-1",
      "sdk-keep": "true",
      team: "billing",
    });
  });

  test("marks a resource as managed by the workspace and drops the application labels", async () => {
    const client = createClient({
      "sdk-app-id": "app-id-1",
      "sdk-name": "my-app",
      "sdk-version": "v1-0-0",
      "sdk-depended-by-app-11111111-1111-4111-8111-111111111111": "publish-events",
      "sdk-job-depended-by-app-11111111-1111-4111-8111-111111111111": "publish-events",
      "sdk-on-app-old": "",
      "sdk-migration": "m0003",
      "sdk-keep": "true",
      team: "billing",
    });

    await writeMetadataLabels(
      client,
      await buildMetaRequest({ trn: "trn:x", owner: { kind: "workspace" } }),
    );

    expect(client.setMetadata.mock.calls[0]?.[0].labels).toEqual({
      "sdk-managed": "workspace",
      "sdk-version": expect.any(String),
      "sdk-migration": "m0003",
      "sdk-keep": "true",
      team: "billing",
    });
  });

  test("keeps the SDK labels when config metadata names one of them", async () => {
    const write = withExtraLabels(
      await buildMetaRequest({ trn: "trn:x", owner: appOwner("my-app", "id-1") }),
      { "sdk-name": "other", "sdk-app-id": "app-other" },
    );

    expect(write.labels).toMatchObject({ "sdk-name": "my-app", "sdk-app-id": "app-id-1" });
  });
});

describe("config metadata against the platform's label rules", () => {
  const validator = createValidator({
    registry: createRegistry(SetMetadataRequestSchema, ...usedTypes(SetMetadataRequestSchema)),
  });
  const trn = "trn:v1:workspace:c98794dd-9bf1-480f-a5c9-bf92b3679d42:application:my-app";

  function platformAccepts(labels: Record<string, string>): boolean {
    const message = create(SetMetadataRequestSchema, { trn, labels });
    return validator.validate(SetMetadataRequestSchema, message).kind === "valid";
  }

  function configAccepts(metadata: Record<string, string>): boolean {
    return AppConfigSchema.safeParse({ name: "my-app", metadata }).success;
  }

  async function labelsFor(metadata: Record<string, string>): Promise<Record<string, string>> {
    const write = await buildMetaRequest({ trn, owner: appOwner("my-app", "id-1") });
    return withExtraLabels(write, metadata).labels ?? {};
  }

  test.each([
    ["a 63-character key", { [`a${"b".repeat(62)}`]: "v" }, true],
    ["a 64-character key", { [`a${"b".repeat(63)}`]: "v" }, false],
    ["an uppercase key", { Team: "v" }, false],
    ["an empty value", { team: "" }, true],
    ["a 63-character value", { team: `v${"1".repeat(62)}` }, true],
    ["a 64-character value", { team: `v${"1".repeat(63)}` }, false],
    ["a dotted value", { team: "1.2.3" }, false],
  ])("agrees with the platform on %s", async (_case, metadata, accepted) => {
    expect(configAccepts(metadata)).toBe(accepted);
    expect(platformAccepts(await labelsFor(metadata))).toBe(accepted);
  });

  test("leaves the label count to the platform", async () => {
    const entries = Object.fromEntries(Array.from({ length: 18 }, (_, i) => [`key-${i}`, "v"]));

    expect(configAccepts(entries)).toBe(true);
    expect(platformAccepts(await labelsFor(entries))).toBe(false);
  });
});

describe("labelCountViolation", () => {
  test("reads the violation the platform reports for too many labels", () => {
    expect(labelCountViolation(labelCountRejection())).toBe("map must be at most 20 entries");
  });

  test.each([
    [
      "another rule",
      new ConnectError("validation error", Code.InvalidArgument, undefined, [
        {
          desc: ViolationsSchema,
          value: create(ViolationsSchema, {
            violations: [{ ruleId: "string.pattern", message: "does not match" }],
          }),
        },
      ]),
    ],
    ["another code", new ConnectError("unavailable", Code.Unavailable)],
    ["a plain error", new Error("map must be at most 20 entries")],
  ])("ignores %s", (_case, error) => {
    expect(labelCountViolation(error)).toBeUndefined();
  });
});

describe("writeMetadataLabels", () => {
  test("removes labels by prefix, keeping the ones the same write sets", async () => {
    const client = mockOperatorClient({
      getMetadata: {
        metadata: { labels: { "sdk-on-app-old": "", "sdk-on-app-shop": "", team: "billing" } },
      },
      setMetadata: {},
    });

    await writeMetadataLabels(client, {
      trn: "trn:x",
      labels: { "sdk-on-app-shop": "" },
      removePrefixes: ["sdk-on-app-"],
    });

    expect(client.setMetadata.mock.calls).toEqual([
      [{ trn: "trn:x", labels: { "sdk-on-app-shop": "", team: "billing" } }],
    ]);
  });

  test("writes a change that only removes labels by prefix", async () => {
    const client = mockOperatorClient({
      getMetadata: { metadata: { labels: { "sdk-on-app-old": "", team: "billing" } } },
      setMetadata: {},
    });

    await writeMetadataLabels(client, { trn: "trn:x", removePrefixes: ["sdk-on-app-"] });

    expect(client.setMetadata.mock.calls).toEqual([
      [{ trn: "trn:x", labels: { team: "billing" } }],
    ]);
  });

  function createClient(labels: Record<string, string> | undefined) {
    return mockOperatorClient({
      getMetadata: labels ? { metadata: { labels } } : {},
      setMetadata: {},
    });
  }

  test("keeps labels the caller did not mention", async () => {
    const client = createClient({ keep: "yes", "sdk-name": "old-app" });

    await writeMetadataLabels(client, { trn: "trn:x", labels: { "sdk-name": "new-app" } });

    expect(client.setMetadata).toHaveBeenCalledWith({
      trn: "trn:x",
      labels: { keep: "yes", "sdk-name": "new-app" },
    });
  });

  test("reads the labels at write time, not from state passed in", async () => {
    // A label written by someone else after this process last read the resource
    // survives, which is the whole point of going through this helper.
    const client = createClient({ "written-by-another-writer": "value" });

    await writeMetadataLabels(client, { trn: "trn:x", labels: { mine: "value" } });

    expect(client.getMetadata).toHaveBeenCalledWith({ trn: "trn:x" });
    expect(client.setMetadata).toHaveBeenCalledWith({
      trn: "trn:x",
      labels: { "written-by-another-writer": "value", mine: "value" },
    });
  });

  test("deletes only the keys named in remove", async () => {
    const client = createClient({ "sdk-name": "app", "sdk-version": "v1-0-0", custom: "value" });

    await writeMetadataLabels(client, {
      trn: "trn:x",
      remove: ["sdk-name", "sdk-version"],
    });

    expect(client.setMetadata).toHaveBeenCalledWith({ trn: "trn:x", labels: { custom: "value" } });
  });

  test("applies remove after labels, so a key can be set and dropped in one call", async () => {
    const client = createClient({ stale: "value" });

    await writeMetadataLabels(client, {
      trn: "trn:x",
      labels: { fresh: "value", stale: "rewritten" },
      remove: ["stale"],
    });

    expect(client.setMetadata).toHaveBeenCalledWith({ trn: "trn:x", labels: { fresh: "value" } });
  });

  test("treats a resource with no metadata yet as having no labels", async () => {
    const client = createClient(undefined);

    await writeMetadataLabels(client, { trn: "trn:x", labels: { mine: "value" } });

    expect(client.setMetadata).toHaveBeenCalledWith({ trn: "trn:x", labels: { mine: "value" } });
  });

  test.each([
    ["the labels are already set to the requested values", { labels: { keep: "yes" } }],
    ["the keys to remove are not there", { remove: ["gone"] }],
  ])("does not write when %s", async (_name, change) => {
    const client = createClient({ keep: "yes" });

    await writeMetadataLabels(client, { trn: "trn:x", ...change });

    expect(client.getMetadata).toHaveBeenCalledWith({ trn: "trn:x" });
    expect(client.setMetadata).not.toHaveBeenCalled();
  });

  test.each([
    ["nothing is requested", {}],
    ["the requested change is empty", { labels: {}, remove: [] }],
  ])("does not touch the resource when %s", async (_name, change) => {
    const client = createClient({ keep: "yes" });

    await writeMetadataLabels(client, { trn: "trn:x", ...change });

    expect(client.getMetadata).not.toHaveBeenCalled();
    expect(client.setMetadata).not.toHaveBeenCalled();
  });
});

describe("withMetadataWriteBatch", () => {
  function createClient(labels: Record<string, string> = {}) {
    return mockOperatorClient({
      getMetadata: { metadata: { labels } },
      setMetadata: {},
      bulkSetMetadata: { results: [] },
    });
  }

  interface CreateStatefulClientHooks {
    beforeGet?: (trn: string) => void;
    afterBulkWrite?: (bulkCall: number) => void;
  }

  function createStatefulClient(
    labelsByTrn: Map<string, Record<string, string>>,
    hooks: CreateStatefulClientHooks,
  ) {
    const client = createClient();
    let bulkCall = 0;
    client.getMetadata.mockImplementation(async (request) => {
      const trn = request.trn ?? "";
      hooks.beforeGet?.(trn);
      return { metadata: { labels: { ...labelsByTrn.get(trn) } } };
    });
    client.bulkSetMetadata.mockImplementation(async (bulkRequest) => {
      if (!bulkRequest.requests) {
        throw new Error("BulkSetMetadata test request is missing requests");
      }
      bulkCall += 1;
      for (const request of bulkRequest.requests) {
        if (!request.trn || !request.labels) {
          throw new Error("BulkSetMetadata test entry is missing trn or labels");
        }
        labelsByTrn.set(request.trn, { ...request.labels });
      }
      hooks.afterBulkWrite?.(bulkCall);
      return { results: [] };
    });
    return client;
  }

  async function queueMetadataWrites(client: MetadataLabelClient, count: number): Promise<void> {
    await Promise.all(
      Array.from({ length: count }, (_, index) =>
        writeMetadataLabels(client, {
          trn: `trn:${String(index).padStart(3, "0")}`,
          labels: { mine: "value" },
        }),
      ),
    );
  }

  test("rejects with the deploy's abort reason, recovering nothing, when the abort keeps a step's first change and the queued writes from being sent", async () => {
    const controller = new AbortController();
    const reason = new Error("stopped");
    const client = mockOperatorClient({
      createWorkspace: {},
      deleteWorkspace: {},
      getMetadata: { metadata: { labels: {} } },
      bulkSetMetadata: { results: [] },
    });
    const sending = withSendGate(client, (method) => {
      if (method === "deleteWorkspace") controller.abort(reason);
    });

    const deployed = withDeploySignal(controller.signal, async () => {
      const bound = deployCall()?.bind(sending) ?? sending;
      await bound.createWorkspace({});
      await deployStep(() =>
        withMetadataWriteBatch(bound, async (batchClient) => {
          await writeMetadataLabels(batchClient, { trn: "trn:x", labels: { mine: "value" } });
          await batchClient.deleteWorkspace({});
        }),
      );
    });

    await expect(deployed).rejects.toBe(reason);
    expect(client.bulkSetMetadata).not.toHaveBeenCalled();
  });

  test("folds queued changes for one TRN into one bulk request", async () => {
    const client = createClient({ keep: "yes" });

    await withMetadataWriteBatch(client, async (batchClient) => {
      await writeMetadataLabels(batchClient, { trn: "trn:x", labels: { first: "value" } });
      await writeMetadataLabels(batchClient, {
        trn: "trn:x",
        labels: { second: "value" },
        remove: ["keep"],
      });
    });

    expect(client.getMetadata).toHaveBeenCalledTimes(1);
    expect(client.setMetadata).not.toHaveBeenCalled();
    expect(client.bulkSetMetadata).toHaveBeenCalledWith({
      requests: [
        {
          trn: "trn:x",
          labels: { first: "value", second: "value" },
        },
      ],
    });
  });

  test("splits more than 100 changed TRNs into valid batches", async () => {
    const client = createClient();

    await withMetadataWriteBatch(client, (batchClient) => queueMetadataWrites(batchClient, 101));

    expect(client.getMetadata).toHaveBeenCalledTimes(101);
    expect(client.setMetadata).not.toHaveBeenCalled();
    expect(client.bulkSetMetadata).toHaveBeenCalledTimes(2);
    expect(client.bulkSetMetadata.mock.calls.map(([request]) => request.requests?.length)).toEqual([
      100, 1,
    ]);
  });

  test("preserves a concurrent label written between bulk chunks", async () => {
    const labelsByTrn = new Map<string, Record<string, string>>();
    const client = createStatefulClient(labelsByTrn, {
      afterBulkWrite(bulkCall) {
        if (bulkCall === 1) {
          labelsByTrn.set("trn:100", {
            ...labelsByTrn.get("trn:100"),
            external: "value",
          });
        }
      },
    });

    await withMetadataWriteBatch(client, (batchClient) => queueMetadataWrites(batchClient, 101));

    expect(labelsByTrn.get("trn:100")).toEqual({ external: "value", mine: "value" });
  });

  test("rereads changes collected across multiple read waves", async () => {
    const labelsByTrn = new Map<string, Record<string, string>>(
      Array.from({ length: 201 }, (_, index) => {
        const trn = `trn:${String(index).padStart(3, "0")}`;
        const labels: Record<string, string> = index % 100 === 0 ? {} : { mine: "value" };
        return [trn, labels] as const;
      }),
    );
    const client = createStatefulClient(labelsByTrn, {
      beforeGet(trn) {
        if (trn === "trn:200") {
          labelsByTrn.set("trn:000", {
            ...labelsByTrn.get("trn:000"),
            external: "value",
          });
        }
      },
    });

    await withMetadataWriteBatch(client, (batchClient) => queueMetadataWrites(batchClient, 201));

    expect(labelsByTrn.get("trn:000")).toEqual({ external: "value", mine: "value" });
    expect(client.getMetadata).toHaveBeenCalledTimes(204);
    expect(client.bulkSetMetadata).toHaveBeenCalledTimes(1);
    expect(client.bulkSetMetadata.mock.calls[0]?.[0].requests).toHaveLength(3);
  });

  test("does not bulk-write candidates that become no-ops during reread", async () => {
    const labelsByTrn = new Map<string, Record<string, string>>(
      Array.from({ length: 101 }, (_, index) => {
        const labels: Record<string, string> = index === 0 ? {} : { mine: "value" };
        return [`trn:${String(index).padStart(3, "0")}`, labels] as const;
      }),
    );
    const client = createStatefulClient(labelsByTrn, {
      beforeGet(trn) {
        if (trn === "trn:100") {
          labelsByTrn.set("trn:000", { mine: "value" });
        }
      },
    });

    await withMetadataWriteBatch(client, (batchClient) => queueMetadataWrites(batchClient, 101));

    expect(client.getMetadata).toHaveBeenCalledTimes(102);
    expect(client.bulkSetMetadata).not.toHaveBeenCalled();
  });

  test("packs changed TRNs across read waves", async () => {
    const client = createClient();
    client.getMetadata.mockImplementation(async (request) => {
      const labels: Record<string, string> =
        Number(request.trn?.slice(-3)) % 3 === 0 ? {} : { mine: "value" };
      return { metadata: { labels } };
    });

    await withMetadataWriteBatch(client, (batchClient) => queueMetadataWrites(batchClient, 301));

    expect(client.getMetadata).toHaveBeenCalledTimes(401);
    expect(client.bulkSetMetadata).toHaveBeenCalledTimes(2);
    expect(client.bulkSetMetadata.mock.calls.map(([request]) => request.requests?.length)).toEqual([
      100, 1,
    ]);
  });

  test("keeps later metadata reads in parallel when a batch is nearly full", async () => {
    const client = createClient();
    const probe = createConcurrencyProbe();
    client.getMetadata.mockImplementation(async (request) => {
      const index = Number(request.trn?.slice(-3));
      if (index >= 100) {
        await probe.run();
      }
      const labels: Record<string, string> = index < 99 ? {} : { mine: "value" };
      return { metadata: { labels } };
    });

    await withMetadataWriteBatch(client, (batchClient) => queueMetadataWrites(batchClient, 200));

    expect(probe.maxInFlight()).toBe(100);
    expect(client.bulkSetMetadata).toHaveBeenCalledTimes(1);
    expect(client.bulkSetMetadata.mock.calls[0]?.[0].requests).toHaveLength(99);
  });

  test("rereads overflow candidates after an earlier bulk", async () => {
    const labelsByTrn = new Map<string, Record<string, string>>(
      Array.from({ length: 201 }, (_, index) => {
        const labels: Record<string, string> = index === 99 ? { mine: "value" } : {};
        return [`trn:${String(index).padStart(3, "0")}`, labels] as const;
      }),
    );
    const client = createStatefulClient(labelsByTrn, {
      afterBulkWrite(bulkCall) {
        if (bulkCall === 1) {
          labelsByTrn.set("trn:101", {
            ...labelsByTrn.get("trn:101"),
            external: "value",
          });
        }
      },
    });

    await withMetadataWriteBatch(client, (batchClient) => queueMetadataWrites(batchClient, 201));

    expect(labelsByTrn.get("trn:101")).toEqual({ external: "value", mine: "value" });
    expect(client.bulkSetMetadata).toHaveBeenCalledTimes(2);
    expect(client.bulkSetMetadata.mock.calls.map(([request]) => request.requests?.length)).toEqual([
      100, 100,
    ]);
  });

  test("does not reread changes that only appear in the final read wave", async () => {
    const client = createClient();
    client.getMetadata.mockImplementation(async (request) => {
      const labels: Record<string, string> =
        Number(request.trn?.slice(-3)) < 100 ? { mine: "value" } : {};
      return { metadata: { labels } };
    });

    await withMetadataWriteBatch(client, (batchClient) => queueMetadataWrites(batchClient, 200));

    expect(client.getMetadata).toHaveBeenCalledTimes(200);
    expect(client.bulkSetMetadata).toHaveBeenCalledTimes(1);
    expect(client.bulkSetMetadata.mock.calls[0]?.[0].requests).toHaveLength(100);
  });

  test("leaves completed bulk chunks applied when a later metadata read fails", async () => {
    const client = createClient();
    vi.when(client.getMetadata)
      .calledWith({ trn: "trn:100" })
      .thenReject(new Error("later read failed"));

    await expect(
      withMetadataWriteBatch(client, (batchClient) => queueMetadataWrites(batchClient, 201)),
    ).rejects.toThrow("later read failed");

    expect(client.getMetadata).toHaveBeenCalledTimes(200);
    expect(client.bulkSetMetadata).toHaveBeenCalledTimes(1);
    expect(client.bulkSetMetadata.mock.calls[0]?.[0].requests).toHaveLength(100);
  });

  test("does not bulk-write queued changes that already hold", async () => {
    const client = createClient({ mine: "value" });

    await withMetadataWriteBatch(client, async (batchClient) => {
      await writeMetadataLabels(batchClient, { trn: "trn:x", labels: { mine: "value" } });
    });

    expect(client.getMetadata).toHaveBeenCalledTimes(1);
    expect(client.bulkSetMetadata).not.toHaveBeenCalled();
  });

  test("flushes queued changes when the apply callback fails", async () => {
    const client = createClient();

    await expect(
      withMetadataWriteBatch(client, async (batchClient) => {
        await writeMetadataLabels(batchClient, { trn: "trn:x", labels: { mine: "value" } });
        throw new Error("apply failed");
      }),
    ).rejects.toThrow("apply failed");

    expect(client.getMetadata).toHaveBeenCalledTimes(1);
    expect(client.bulkSetMetadata).toHaveBeenCalledWith({
      requests: [{ trn: "trn:x", labels: { mine: "value" } }],
    });
  });

  test("writes changes queued by an apply sibling after recovery flush starts", async () => {
    const client = createClient();
    let releaseBulkWrite!: () => void;
    const allowBulkWrite = new Promise<void>((resolve) => {
      releaseBulkWrite = resolve;
    });
    let signalBulkWriteStarted!: () => void;
    const bulkWriteStarted = new Promise<void>((resolve) => {
      signalBulkWriteStarted = resolve;
    });
    client.bulkSetMetadata.mockImplementationOnce(async () => {
      signalBulkWriteStarted();
      await allowBulkWrite;
      return { results: [] };
    });
    let releaseLateWrite!: () => void;
    const allowLateWrite = new Promise<void>((resolve) => {
      releaseLateWrite = resolve;
    });
    let signalLateWriteStarted!: () => void;
    const lateWriteStarted = new Promise<void>((resolve) => {
      signalLateWriteStarted = resolve;
    });
    let lateWrite!: Promise<void>;

    const result = withMetadataWriteBatch(client, async (batchClient) => {
      await writeMetadataLabels(batchClient, {
        trn: "trn:early",
        labels: { mine: "early" },
      });
      lateWrite = (async () => {
        await allowLateWrite;
        signalLateWriteStarted();
        await writeMetadataLabels(batchClient, {
          trn: "trn:late",
          labels: { mine: "late" },
        });
      })();
      await Promise.all([Promise.reject(new Error("apply failed")), lateWrite]);
    });
    const rejection = (async () => {
      await expect(result).rejects.toThrow("apply failed");
    })();

    await bulkWriteStarted;
    releaseLateWrite();
    await lateWriteStarted;

    expect(client.getMetadata).toHaveBeenCalledTimes(1);
    expect(client.setMetadata).not.toHaveBeenCalled();

    releaseBulkWrite();
    await rejection;
    await lateWrite;

    expect(client.bulkSetMetadata).toHaveBeenCalledWith({
      requests: [{ trn: "trn:early", labels: { mine: "early" } }],
    });
    expect(client.setMetadata).toHaveBeenCalledWith({
      trn: "trn:late",
      labels: { mine: "late" },
    });
  });

  test("reports both errors when the recovery flush also fails", async () => {
    const client = createClient();
    const applyError = new Error("apply failed");
    const flushError = new Error("bulk write failed");
    client.bulkSetMetadata.mockRejectedValueOnce(flushError);

    await expect(
      withMetadataWriteBatch(client, async (batchClient) => {
        await writeMetadataLabels(batchClient, { trn: "trn:x", labels: { mine: "value" } });
        throw applyError;
      }),
    ).rejects.toMatchObject({
      name: "AggregateError",
      message:
        "Resource apply failed: apply failed\nQueued metadata recovery failed: bulk write failed",
      cause: flushError,
      errors: [applyError, flushError],
    });
  });

  test("reports only the apply error when the lost deploy lock refuses the recovery flush", async () => {
    const client = createClient();
    const applyError = new Error("apply failed");
    client.bulkSetMetadata.mockRejectedValueOnce(
      ConnectError.from(deployLockLostError("workspace-id")),
    );

    await expect(
      withMetadataWriteBatch(client, async (batchClient) => {
        await writeMetadataLabels(batchClient, { trn: "trn:x", labels: { mine: "value" } });
        throw applyError;
      }),
    ).rejects.toBe(applyError);
  });

  test("preserves actionable causes when both apply and recovery fail", async () => {
    const client = createClient();
    const applyError = CLIError({
      code: "DEPLOY_PLAN_STALE",
      message: "Resource changed",
      next: { command: "tailor", args: ["deploy", "--dry-run"] },
      context: { resource: "Order" },
    });
    const flushError = new ConnectError("Service unavailable", Code.Unavailable);
    client.bulkSetMetadata.mockRejectedValueOnce(flushError);
    const error = await withMetadataWriteBatch(client, async (batchClient) => {
      await writeMetadataLabels(batchClient, { trn: "trn:x", labels: { mine: "value" } });
      throw applyError;
    }).catch((error: unknown) => error);

    expect(error).toBeInstanceOf(AggregateError);
    expect(error).toHaveProperty("message", expect.stringContaining("tailor deploy --dry-run"));
    expect(error).toHaveProperty(
      "message",
      expect.stringMatching(
        /\nQueued metadata recovery failed: \[unavailable\] Service unavailable\n {2}Check network connectivity/,
      ),
    );
    expect(errorToJson(error).error).toMatchObject({
      code: "DEPLOY_METADATA_RECOVERY_FAILED",
      context: {
        apply: {
          code: "DEPLOY_PLAN_STALE",
          next: applyError.next,
          context: { resource: "Order" },
        },
        recovery: { code: "RPC_UNAVAILABLE" },
      },
    });
    expect(errorToJson(error, { includeStack: true }).error).toMatchObject({
      context: {
        apply: { stack: applyError.stack },
        recovery: { stack: flushError.stack },
      },
    });
    expect(JSON.stringify(errorToJson(error))).not.toContain('"stack"');
  });

  test("does not issue a bulk write when a metadata read fails", async () => {
    const client = createClient();
    client.getMetadata.mockRejectedValueOnce(new Error("metadata read failed"));

    await expect(
      withMetadataWriteBatch(client, async (batchClient) => {
        await writeMetadataLabels(batchClient, { trn: "trn:x", labels: { mine: "value" } });
      }),
    ).rejects.toThrow("metadata read failed");

    expect(client.bulkSetMetadata).not.toHaveBeenCalled();
  });

  test("stops reading and writing after the first failed bulk chunk", async () => {
    const client = createClient();
    client.bulkSetMetadata.mockRejectedValueOnce(new Error("bulk write failed"));

    await expect(
      withMetadataWriteBatch(client, (batchClient) => queueMetadataWrites(batchClient, 101)),
    ).rejects.toThrow("bulk write failed");

    expect(client.getMetadata).toHaveBeenCalledTimes(100);
    expect(client.bulkSetMetadata).toHaveBeenCalledTimes(1);
    expect(client.bulkSetMetadata.mock.calls[0]?.[0].requests).toHaveLength(100);
  });
});

describe("setMetadata call sites", () => {
  const srcDir = path.resolve(__dirname, "../..");

  function callsSetMetadata(file: string): boolean {
    // \s so a call the formatter wrapped across lines still counts.
    return /\.\s*setMetadata\s*\(/.test(fs.readFileSync(file, "utf-8"));
  }

  test("only the helper calls setMetadata directly", () => {
    // SetMetadata replaces the whole label map, so a call that does not re-read
    // first can delete labels written since this process last looked. Route new
    // writes through writeMetadataLabels instead of adding a call site here.
    const files = listSourceFiles(srcDir);
    const relativeFiles = files.map((file) => path.relative(srcDir, file));
    expect(relativeFiles).toContain("cli/deploy/label.ts");

    const offenders = files
      .filter(callsSetMetadata)
      .map((file) => path.relative(srcDir, file))
      .filter((file) => file !== "cli/deploy/label.ts");

    expect(offenders).toEqual([]);
  });
});

describe("nested resource TRNs", () => {
  const ws = "0191b0f4-1c4e-7d3a-9f2b-8c5a4e6d7b81";

  // The platform reads everything after the workspace id as alternating
  // key/value pairs (pkg/trn ParseWorkspace) and matches the pair list against
  // one resource type: tailordb_type is [tailordb, type], pipeline_resolver is
  // [pipeline, resolver]. A wrong shape parses as a different type or not at all.
  test("names a TailorDB table as the namespace pair followed by the type pair", () => {
    expect(tailorDBTypeTrn(ws, "db", "Order")).toBe(
      `trn:v1:workspace:${ws}:tailordb:db:type:Order`,
    );
  });

  test("names a resolver as the namespace pair followed by the resolver pair", () => {
    expect(resolverTrn(ws, "pipeline", "processOrder")).toBe(
      `trn:v1:workspace:${ws}:pipeline:pipeline:resolver:processOrder`,
    );
  });

  test("keeps a namespace TRN distinct from a type TRN inside it", () => {
    expect(tailorDBTypeTrn(ws, "db", "Order")).not.toBe(resourceTrn(ws, "tailordb", "db"));
    expect(tailorDBTypeTrn(ws, "db", "Order")).toContain(`${resourceTrn(ws, "tailordb", "db")}:`);
  });
});

describe("labels the Platform allows no more of", () => {
  const limit = 4;
  const onApp = (...apps: string[]) =>
    Object.fromEntries(apps.map((app) => [`sdk-on-app-${app}`, ""]));
  function limitedClient(labelsByTrn: Map<string, Record<string, string>>) {
    const client = mockOperatorClient({
      getMetadata: { metadata: { labels: {} } },
      setMetadata: {},
      bulkSetMetadata: { results: [] },
    });
    client.getMetadata.mockImplementation(async ({ trn }) => ({
      metadata: { labels: { ...labelsByTrn.get(trn ?? "") } },
    }));
    client.setMetadata.mockImplementation(async ({ trn, labels }) => {
      if (Object.keys(labels ?? {}).length > limit) throw labelCountRejection();
      labelsByTrn.set(trn ?? "", { ...labels });
      return {};
    });
    client.bulkSetMetadata.mockImplementation(async ({ requests }) => {
      if (requests?.some(({ labels }) => Object.keys(labels ?? {}).length > limit)) {
        throw new Error("bulk over the limit");
      }
      for (const { trn, labels } of requests ?? []) labelsByTrn.set(trn ?? "", { ...labels });
      return { results: [] };
    });
    return client;
  }

  describe("dropped while a deploy batches label writes", () => {
    const migrating = async (batchClient: MetadataLabelClient) => {
      await writeMetadataLabelsDroppingOnAppLabels(batchClient, {
        trn: "trn:db",
        labels: { "sdk-migration-in-progress": "m0002" },
      });
      await writeMetadataLabelsDirect(batchClient, {
        trn: "trn:db",
        remove: ["sdk-migration-in-progress"],
      });
    };

    test("puts the sdk-on-app labels a migration write dropped back once there is room", async () => {
      const labelsByTrn = new Map([
        ["trn:db", { "sdk-managed": "workspace", ...onApp("a", "b", "c") }],
      ]);
      const client = limitedClient(labelsByTrn);

      await withMetadataWriteBatch(client, migrating);

      expect(labelsByTrn.get("trn:db")).toEqual({
        "sdk-managed": "workspace",
        ...onApp("a", "b", "c"),
      });
    });

    test("leaves out a dropped label that the deploy's own write for the resource removes", async () => {
      const labelsByTrn = new Map([
        ["trn:db", { "sdk-managed": "workspace", ...onApp("a", "b", "c") }],
      ]);
      const client = limitedClient(labelsByTrn);

      await withMetadataWriteBatch(client, async (batchClient) => {
        await writeMetadataLabels(batchClient, {
          trn: "trn:db",
          labels: { "sdk-managed": "workspace", ...onApp("a", "b") },
          removePrefixes: ["sdk-on-app-"],
        });
        await migrating(batchClient);
      });

      expect(labelsByTrn.get("trn:db")).toEqual({ "sdk-managed": "workspace", ...onApp("a", "b") });
    });
  });

  test("writes the rest of a rejected bulk and as many sdk-on-app labels as fit on each rejected resource", async () => {
    const labelsByTrn = new Map<string, Record<string, string>>();
    const client = limitedClient(labelsByTrn);
    client.bulkSetMetadata
      .mockRejectedValueOnce(bulkLabelCountRejection())
      .mockImplementationOnce(async ({ requests }) => {
        for (const { trn, labels } of requests ?? []) labelsByTrn.set(trn ?? "", { ...labels });
        return { results: [] };
      });
    const dropped = vi.fn();
    const write = (trn: string, labels: Record<string, string>) => ({
      trn,
      labels: { "sdk-managed": "workspace", ...labels },
    });

    await withMetadataWriteBatch(
      client,
      async (batchClient) => {
        await writeMetadataLabels(batchClient, write("trn:a", onApp("e", "d", "c", "b", "a")));
        await writeMetadataLabels(batchClient, write("trn:b", onApp("shop")));
        await writeMetadataLabels(batchClient, write("trn:c", onApp("x", "y", "z", "w")));
      },
      dropped,
    );

    expect(client.bulkSetMetadata.mock.calls[1]?.[0].requests?.map(({ trn }) => trn)).toEqual([
      "trn:b",
    ]);
    expect(labelsByTrn.get("trn:a")).toEqual({
      "sdk-managed": "workspace",
      ...onApp("a", "b", "c"),
    });
    expect(labelsByTrn.get("trn:b")).toEqual({ "sdk-managed": "workspace", ...onApp("shop") });
    expect(labelsByTrn.get("trn:c")).toEqual({
      "sdk-managed": "workspace",
      ...onApp("w", "x", "y"),
    });
    expect(dropped.mock.calls).toEqual([
      [{ trn: "trn:a", applications: ["d", "e"] }],
      [{ trn: "trn:c", applications: ["z"] }],
    ]);
  });

  test("reports the sdk-on-app labels left off a write queued after the flush started", async () => {
    const labelsByTrn = new Map([
      ["trn:late", { "sdk-managed": "workspace", ...onApp("a", "b", "c") }],
    ]);
    const client = limitedClient(labelsByTrn);
    let bulkStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      bulkStarted = resolve;
    });
    let releaseBulk!: () => void;
    const released = new Promise<void>((resolve) => {
      releaseBulk = resolve;
    });
    client.bulkSetMetadata.mockImplementationOnce(async () => {
      bulkStarted();
      await released;
      return { results: [] };
    });
    const dropped = vi.fn();
    let late!: Promise<void>;

    await withMetadataWriteBatch(
      client,
      async (batchClient) => {
        await writeMetadataLabels(batchClient, { trn: "trn:early", labels: { mine: "early" } });
        late = (async () => {
          await started;
          const write = writeMetadataLabels(batchClient, { trn: "trn:late", labels: onApp("d") });
          releaseBulk();
          await write;
        })();
      },
      dropped,
    );
    await late;

    expect(dropped).toHaveBeenCalledExactlyOnceWith({ trn: "trn:late", applications: ["d"] });
  });

  test("rethrows a rejected bulk whose rejected request has no sdk-on-app labels", async () => {
    const client = limitedClient(new Map());
    client.bulkSetMetadata.mockRejectedValueOnce(bulkLabelCountRejection());

    await expect(
      withMetadataWriteBatch(client, async (batchClient) => {
        await writeMetadataLabels(batchClient, { trn: "trn:a", labels: { mine: "a" } });
        await writeMetadataLabels(batchClient, { trn: "trn:b", labels: { mine: "b" } });
        await writeMetadataLabels(batchClient, { trn: "trn:c", labels: onApp("shop") });
      }),
    ).rejects.toThrow("requests[0].labels");
    expect(client.bulkSetMetadata).toHaveBeenCalledOnce();
    expect(client.setMetadata).not.toHaveBeenCalled();
  });

  test("keeps a migration label that does not fit by dropping sdk-on-app labels", async () => {
    const labelsByTrn = new Map([
      ["trn:db", { "sdk-managed": "workspace", ...onApp("a", "b", "c") }],
    ]);
    const client = limitedClient(labelsByTrn);

    await writeMetadataLabelsDroppingOnAppLabels(client, {
      trn: "trn:db",
      labels: { "sdk-migration-in-progress": "m0002" },
    });

    expect(labelsByTrn.get("trn:db")).toEqual({
      "sdk-managed": "workspace",
      "sdk-migration-in-progress": "m0002",
      ...onApp("a", "b"),
    });
  });

  test("fails when the other labels alone are more than the Platform allows", async () => {
    const trn = "trn:v1:workspace:ws:tailordb:db";
    const labelsByTrn = new Map([[trn, { a: "1", b: "2", c: "3", d: "4" }]]);
    const client = limitedClient(labelsByTrn);

    await expect(
      writeMetadataLabelsDroppingOnAppLabels(client, {
        trn,
        labels: { "sdk-managed": "workspace", ...onApp("shop") },
      }),
    ).rejects.toMatchObject({
      code: "METADATA_LABEL_LIMIT_EXCEEDED",
      message: expect.stringContaining('TailorDB namespace "db" holds more labels'),
      context: { resourceType: "tailordb.service", name: "db", trn },
    });
  });
});
