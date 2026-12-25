import { Code, ConnectError } from "@connectrpc/connect";
import { describe, expect, test, vi } from "vitest";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { checkVaultManaged, releaseVaultOwnership } from "./check-vault-managed";
import type * as LoggerModule from "#/cli/ui/logger";
import type { MessageInitShape } from "@bufbuild/protobuf";
import type { MetadataSchema } from "@tailor-platform/tailor-proto/metadata_resource_pb";

const logger = await vi.hoisted(async () => {
  const { mockCliLogger } = await import("@tailor-platform/shared/test-helpers/cli-logger");
  const actual = await vi.importActual<typeof LoggerModule>("#/cli/ui/logger");
  return mockCliLogger(actual.logger);
});

vi.mock("#/cli/ui/logger", async (importOriginal) => ({
  ...(await importOriginal<typeof LoggerModule>()),
  logger,
}));

const TRN = "trn:v1:workspace:ws-1:vault:my-vault";

const clientWithMetadata = (metadata: MessageInitShape<typeof MetadataSchema>) =>
  mockOperatorClient({ getMetadata: { metadata } });

describe("checkVaultManaged", () => {
  test("returns isManaged: true with labels when vault has sdk-name label", async () => {
    const client = clientWithMetadata({
      labels: { "sdk-name": "my-app", "sdk-version": "v1-0-0", custom: "value" },
    });

    const result = await checkVaultManaged({ client, workspaceId: "ws-1", vaultName: "my-vault" });

    expect(result.isManaged).toBe(true);
    expect(result.trn).toBe(TRN);
    expect(result.existingLabels).toEqual({
      "sdk-name": "my-app",
      "sdk-version": "v1-0-0",
      custom: "value",
    });
  });

  test("returns isManaged: true when a workspace config manages the vault", async () => {
    const client = clientWithMetadata({
      labels: { "sdk-managed": "workspace", "sdk-version": "v1-0-0" },
    });

    const result = await checkVaultManaged({ client, workspaceId: "ws-1", vaultName: "my-vault" });

    expect(result.isManaged).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(
      'Vault "my-vault" is managed by the workspace config. Changes made via CLI may conflict with the config on the next apply.',
    );
  });

  test("returns isManaged: false when vault has no sdk-name label", async () => {
    const client = clientWithMetadata({ labels: {} });

    const result = await checkVaultManaged({ client, workspaceId: "ws-1", vaultName: "my-vault" });

    expect(result.isManaged).toBe(false);
  });

  test.each([
    { reason: "the vault does not exist", code: Code.NotFound },
    { reason: "no vault can have the name", code: Code.InvalidArgument },
  ])("returns isManaged: false when $reason", async ({ code }) => {
    const client = mockOperatorClient({
      getMetadata: () => Promise.reject(new ConnectError("rejected", code)),
    });

    const result = await checkVaultManaged({ client, workspaceId: "ws-1", vaultName: "my-vault" });

    expect(result.isManaged).toBe(false);
  });

  test("rejects when the Platform cannot say whether the vault is managed", async () => {
    const error = new ConnectError("unavailable", Code.Unavailable);
    const client = mockOperatorClient({ getMetadata: () => Promise.reject(error) });

    await expect(
      checkVaultManaged({ client, workspaceId: "ws-1", vaultName: "my-vault" }),
    ).rejects.toBe(error);
  });
});

describe("releaseVaultOwnership", () => {
  test.each([
    [
      "removes sdk-name and sdk-version labels via setMetadata",
      { "sdk-name": "my-app", "sdk-version": "v1-0-0", custom: "value" },
      { custom: "value" },
    ],
    [
      "sets empty labels when only sdk labels exist",
      { "sdk-name": "my-app", "sdk-version": "v1-0-0" },
      {},
    ],
    [
      // Ownership is decided by sdk-app-id alone, so a vault that kept it would
      // still be deleted by the next deploy of a config that dropped it.
      "removes sdk-app-id, which decides ownership on its own",
      { "sdk-name": "my-app", "sdk-version": "v1-0-0", "sdk-app-id": "app-uuid", custom: "value" },
      { custom: "value" },
    ],
    [
      "removes the workspace mark, which decides ownership on its own",
      { "sdk-managed": "workspace", "sdk-version": "v1-0-0", custom: "value" },
      { custom: "value" },
    ],
  ])("%s", async (_name, remoteLabels, expectedLabels) => {
    const client = mockOperatorClient({
      getMetadata: { metadata: { labels: remoteLabels } },
      setMetadata: {},
    });

    await releaseVaultOwnership({ client, trn: TRN });

    expect(client.setMetadata).toHaveBeenCalledWith({ trn: TRN, labels: expectedLabels });
  });

  test("keeps a label written after checkVaultManaged read the metadata", async () => {
    const client = mockOperatorClient({
      getMetadata: {
        metadata: { labels: { "sdk-name": "my-app", "sdk-version": "v1-0-0", added: "later" } },
      },
      setMetadata: {},
    });

    await releaseVaultOwnership({ client, trn: TRN });

    expect(client.setMetadata).toHaveBeenCalledWith({ trn: TRN, labels: { added: "later" } });
  });
});
