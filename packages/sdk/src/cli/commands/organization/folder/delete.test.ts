import { Code, ConnectError } from "@connectrpc/connect";
import { runCommand } from "@politty/zod";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { fakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import {
  mockOperatorClient,
  type OperatorClientMocks,
  withOperatorClientMocks,
} from "#/cli/test-helpers/operator-client";
import { platformLoginForTest, testAccessToken } from "#/cli/test-helpers/platform-login";
import { prompt } from "#/cli/ui/prompt";
import { deleteCommand, deleteFolder } from "./delete";
import type { OperatorClient } from "#/cli/platform/client";
import type * as LoggerModule from "#/cli/ui/logger";

vi.mock("#/cli/args/readonly-guard", () => ({
  assertWritable: vi.fn(),
}));

vi.mock("#/cli/ui/prompt", () => ({
  prompt: {
    confirm: vi.fn(),
  },
}));

const logger = await vi.hoisted(async () => {
  const { mockCliLogger } = await import("@tailor-platform/shared/test-helpers/cli-logger");
  const actual = await vi.importActual<typeof LoggerModule>("#/cli/ui/logger");
  return mockCliLogger(actual.logger);
});

vi.mock("#/cli/ui/logger", async (importOriginal) => ({
  ...(await importOriginal<typeof LoggerModule>()),
  logger,
}));

const ORGANIZATION_ID = "11111111-1111-4111-8111-111111111111";
const FOLDER_ID = "22222222-2222-4222-8222-222222222222";

const argv = ["--organization-id", ORGANIZATION_ID, "--folder-id", FOLDER_ID, "--yes"];

function mockClient<K extends keyof OperatorClient = never>(overrides?: OperatorClientMocks<K>) {
  const client = withOperatorClientMocks(
    mockOperatorClient({
      getOrganizationFolder: { folder: { name: "docs" } },
      deleteOrganizationFolder: {},
    }),
    overrides,
  );
  return client;
}

function runDelete(client: OperatorClient, args: string[] = argv) {
  return runCommand(deleteCommand, args, { deps: fakeCliDeps({ client }) });
}

describe("organization folder delete", () => {
  beforeEach(() => {
    platformLoginForTest();
  });

  test("deletes the folder after the existence check succeeds", async () => {
    const client = mockClient({});
    const deps = fakeCliDeps({ client });

    const result = await runCommand(deleteCommand, argv, { deps });

    expect(result.error).toBeUndefined();
    expect(deps.initOperatorClient).toHaveBeenCalledWith(testAccessToken);
    expect(client.deleteOrganizationFolder).toHaveBeenCalledWith({
      organizationId: ORGANIZATION_ID,
      folderId: FOLDER_ID,
    });
    expect(logger.success).toHaveBeenCalledWith('Folder "docs" deleted successfully.');
  });

  test("reports not found when the lookup succeeds without a folder", async () => {
    const client = mockClient({
      getOrganizationFolder: {},
    });

    const result = await runDelete(client);

    expect(result.error?.message).toBe(`Folder "${FOLDER_ID}" not found.`);
    expect(client.deleteOrganizationFolder).not.toHaveBeenCalled();
  });

  test("reports not found when the lookup fails with NotFound", async () => {
    const failure = new ConnectError("folder missing", Code.NotFound);
    const client = mockClient({
      getOrganizationFolder: () => Promise.reject(failure),
    });

    const result = await runDelete(client);

    expect(result.error?.message).toBe(`Folder "${FOLDER_ID}" not found.`);
    expect(result.error?.cause).toBe(failure);
    expect(client.deleteOrganizationFolder).not.toHaveBeenCalled();
  });

  test("deletes when the confirmation is accepted", async () => {
    const client = mockClient({});
    vi.mocked(prompt.confirm).mockResolvedValue(true);

    const result = await runDelete(client, argv.slice(0, -1));

    expect(result.success).toBe(true);
    expect(client.deleteOrganizationFolder).toHaveBeenCalledWith({
      organizationId: ORGANIZATION_ID,
      folderId: FOLDER_ID,
    });
  });

  test("fails without deleting when the confirmation is declined", async () => {
    const client = mockClient({});
    vi.mocked(prompt.confirm).mockResolvedValue(false);

    const result = await runDelete(client, argv.slice(0, -1));

    expect(prompt.confirm).toHaveBeenCalledWith({
      message: 'Are you sure you want to delete folder "docs"?',
    });
    expect(result.error).toMatchObject({ code: "FOLDER_DELETION_CANCELLED" });
    expect(client.deleteOrganizationFolder).not.toHaveBeenCalled();
  });

  test("propagates lookup failures other than NotFound", async () => {
    const failure = new ConnectError("backend unavailable", Code.Unavailable);
    const client = mockClient({
      getOrganizationFolder: () => Promise.reject(failure),
    });

    const result = await runDelete(client);

    expect(result.error).toBe(failure);
    expect(client.deleteOrganizationFolder).not.toHaveBeenCalled();
  });

  test("prints the deleted folder under JSON output", async () => {
    const client = mockClient({});
    using _json = jsonMode();

    const result = await runDelete(client);

    expect(result.error).toBeUndefined();
    expect(logger.out).toHaveBeenCalledWith({
      changed: true,
      organizationId: ORGANIZATION_ID,
      folderId: FOLDER_ID,
      name: "docs",
    });
  });

  test("returns the deleted folder from the programmatic API", async () => {
    const client = mockClient();

    const result = await deleteFolder({ organizationId: ORGANIZATION_ID, folderId: FOLDER_ID });

    expect(result).toEqual({ changed: true, organizationId: ORGANIZATION_ID, folderId: FOLDER_ID });
    expect(client.deleteOrganizationFolder).toHaveBeenCalledWith({
      organizationId: ORGANIZATION_ID,
      folderId: FOLDER_ID,
    });
  });
});
