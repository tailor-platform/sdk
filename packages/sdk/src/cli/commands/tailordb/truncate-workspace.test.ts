import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { fakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest, testWorkspaceId } from "#/cli/test-helpers/platform-login";
import { silenceLogger } from "#/cli/test-helpers/silence-logger";
import { writeWorkspaceProject } from "#/cli/test-helpers/workspace-config";
import { truncateWith } from "./truncate";

function workspaceClient(tables: Record<string, string[]>) {
  const client = mockOperatorClient({
    truncateTailorDBType: {},
    truncateTailorDBTypes: {},
    listTailorDBTypes: async ({ namespaceName }) => ({
      tailordbTypes: (tables[namespaceName ?? ""] ?? []).map((name) => ({ name })),
      nextPageToken: "",
    }),
  });
  return { client, deps: fakeCliDeps({ client }) };
}

describe("truncate with a workspace config", () => {
  let dir: string;
  let configPath: string;

  beforeEach(() => {
    dir = tempDirForTest(".workspace-truncate-", { parent: import.meta.dirname });
    configPath = writeWorkspaceProject(dir);
    platformLoginForTest({ workspaceId: testWorkspaceId });
    vi.stubEnv("TAILOR_BUILD_OUTPUT_DIR", path.join(dir, ".tailor"));
    silenceLogger("log", "info", "success", "warn", "debug");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  test("--all truncates every namespace, including one no application lists", async () => {
    const { client, deps } = workspaceClient({});

    await truncateWith(deps, { configPath, all: true });

    expect(
      client.truncateTailorDBTypes.mock.calls.map(([request]) => request.namespaceName),
    ).toEqual(["customer-db", "order-db", "ledger-db"]);
  });

  test("names the namespace --namespace gives when a table is not in it", async () => {
    const { deps } = workspaceClient({ "order-db": ["Order"] });

    await expect(
      truncateWith(deps, { configPath, tables: ["Order"], namespace: "ledger-db" }),
    ).rejects.toMatchObject({
      code: "TAILORDB_TABLE_NOT_FOUND",
      message: 'The following tables were not found in namespace "ledger-db": Order',
    });
  });

  test("rejects a table several namespaces have, and truncates it in the one --namespace names", async () => {
    const { client, deps } = workspaceClient({
      "order-db": ["Order"],
      "ledger-db": ["Entry", "Order"],
    });

    await expect(truncateWith(deps, { configPath, tables: ["Order"] })).rejects.toMatchObject({
      code: "TAILORDB_TABLE_NAMESPACE_AMBIGUOUS",
    });
    expect(client.truncateTailorDBType).not.toHaveBeenCalled();

    await truncateWith(deps, { configPath, tables: ["Order"], namespace: "ledger-db" });
    expect(client.truncateTailorDBType).toHaveBeenCalledWith({
      workspaceId: testWorkspaceId,
      namespaceName: "ledger-db",
      tailordbTypeName: "Order",
    });
  });
});
