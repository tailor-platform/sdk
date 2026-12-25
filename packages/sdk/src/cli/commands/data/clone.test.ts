import * as fs from "node:fs";
import { Code, ConnectError } from "@connectrpc/connect";
import { runCommand } from "@politty/zod";
import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import { CloneOperationStatus } from "@tailor-platform/tailor-proto/application_pb";
import * as path from "pathe";
import { describe, test, expect, vi, beforeEach } from "vitest";
import { fakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest, testWorkspaceId } from "#/cli/test-helpers/platform-login";
import { brandedDefault } from "#/cli/test-helpers/workspace-config";
import { logger } from "#/cli/ui/logger";
import { cloneCommand } from "./clone";
import type * as ConfigLoader from "#/cli/config/config-loader";

const configLoader = vi.hoisted(() => ({ loadConfigFile: vi.fn() }));

const client = mockOperatorClient({
  getApplication: {},
  cloneApplicationData: {},
  getCloneApplicationDataOperation: {},
});
const deps = fakeCliDeps({ client });

vi.mock("#/cli/config/config-loader", async (importOriginal) => ({
  ...(await importOriginal()),
  ...configLoader,
}));
vi.mock("#/cli/ui/prompt", () => ({
  prompt: { confirm: vi.fn().mockResolvedValue(true) },
}));

const baseArgs = ["--from", "src", "--to", "dst", "--name", "my-app", "--yes"];

describe("data clone", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    platformLoginForTest();
    configLoader.loadConfigFile.mockResolvedValue({
      kind: "config",
      config: { name: "config-app", path: "/project/tailor.config.ts" },
      plugins: [],
    });
    client.getApplication.mockResolvedValue({});
    client.cloneApplicationData.mockResolvedValue({ operationId: "op-1" });
    client.getCloneApplicationDataOperation.mockResolvedValue({
      status: CloneOperationStatus.COMPLETED,
      errorMessage: "",
    });
  });

  test("starts the clone with the same application name for the source and the target", async () => {
    const result = await runCommand(cloneCommand, baseArgs, { deps });

    expect(result.exitCode).toBe(0);
    expect(client.cloneApplicationData).toHaveBeenCalledWith({
      sourceWorkspaceId: "src",
      sourceApplicationName: "my-app",
      targetWorkspaceId: "dst",
      targetApplicationName: "my-app",
      copyFiles: false,
      copyIdpUsers: false,
    });
  });

  test("uses the application name from the config for the source and the target when --name is omitted", async () => {
    const result = await runCommand(cloneCommand, ["--from", "src", "--to", "dst", "--yes"], {
      deps,
    });

    expect(result.exitCode).toBe(0);
    expect(client.cloneApplicationData).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceApplicationName: "config-app",
        targetApplicationName: "config-app",
      }),
    );
  });

  test("does not load the config when --name is given", async () => {
    await runCommand(cloneCommand, baseArgs, { deps });

    expect(configLoader.loadConfigFile).not.toHaveBeenCalled();
  });

  test("fails without calling the API when --name is omitted and the config cannot be loaded", async () => {
    configLoader.loadConfigFile.mockRejectedValue(new Error("Configuration file not found"));

    const result = await runCommand(cloneCommand, ["--from", "src", "--to", "dst", "--yes"], {
      deps,
    });

    expect(result.exitCode).not.toBe(0);
    expect(client.cloneApplicationData).not.toHaveBeenCalled();
  });

  test("puts status: completed in the output once the wait finishes", async () => {
    using _json = jsonMode();
    const out = vi.spyOn(logger, "out").mockImplementation(() => {});

    await runCommand(cloneCommand, baseArgs, { deps });

    expect(out).toHaveBeenCalledWith(
      expect.objectContaining({ operationId: "op-1", status: "completed" }),
    );
  });

  test("puts status: started in the output with --no-wait", async () => {
    using _json = jsonMode();
    const out = vi.spyOn(logger, "out").mockImplementation(() => {});

    await runCommand(cloneCommand, [...baseArgs, "--no-wait"], { deps });

    expect(out).toHaveBeenCalledWith(
      expect.objectContaining({ operationId: "op-1", status: "started" }),
    );
  });

  test("fails without starting the clone and points to tailor deploy when the target has no application", async () => {
    client.getApplication.mockRejectedValue(new ConnectError("not found", Code.NotFound));

    const result = await runCommand(cloneCommand, ["--from", "src", "--to", "dst", "--yes"], {
      deps,
    });

    expect(result.error).toMatchObject({
      code: "DATA_CLONE_TARGET_APPLICATION_NOT_FOUND",
      next: { command: "tailor", args: ["deploy", "--workspace-id=dst"] },
    });
    expect(client.getApplication).toHaveBeenCalledWith({
      workspaceId: "dst",
      applicationName: "config-app",
    });
    expect(client.cloneApplicationData).not.toHaveBeenCalled();
  });

  test("describes the deploy step in words instead of an executable command when --name is given", async () => {
    client.getApplication.mockRejectedValue(new ConnectError("not found", Code.NotFound));

    const result = await runCommand(cloneCommand, baseArgs, { deps });

    expect(result.error).toMatchObject({ code: "DATA_CLONE_TARGET_APPLICATION_NOT_FOUND" });
    expect((result.error as { next?: unknown }).next).toBeUndefined();
    expect((result.error as { suggestion?: string }).suggestion).toContain("my-app");
  });

  test("also suggests checking access when the target application is not found", async () => {
    client.getApplication.mockRejectedValue(new ConnectError("not found", Code.NotFound));

    const result = await runCommand(cloneCommand, baseArgs, { deps });

    expect((result.error as { suggestion?: string }).suggestion).toContain("access");
  });

  test("returns the error as is when checking the target application fails with anything but NotFound", async () => {
    client.getApplication.mockRejectedValue(new ConnectError("denied", Code.PermissionDenied));

    const result = await runCommand(cloneCommand, baseArgs, { deps });

    expect(result.error).not.toMatchObject({ code: "DATA_CLONE_TARGET_APPLICATION_NOT_FOUND" });
    expect(client.cloneApplicationData).not.toHaveBeenCalled();
  });

  test("keeps the server message and explains the clone conditions and remedies on FailedPrecondition", async () => {
    client.cloneApplicationData.mockRejectedValue(
      new ConnectError(
        'target namespace "testdb" already contains data in tables: User',
        Code.FailedPrecondition,
      ),
    );

    const result = await runCommand(cloneCommand, baseArgs, { deps });

    expect(result.error).toMatchObject({
      code: "DATA_CLONE_PRECONDITION_FAILED",
      message: 'target namespace "testdb" already contains data in tables: User',
    });
    const suggestion = (result.error as { suggestion?: string }).suggestion;
    expect(suggestion).toContain("tailordb truncate");
    expect(suggestion).toContain("the project that owns it");
    expect(suggestion).not.toContain("--all");
  });

  test("says that truncate does not remove IdP users when the target is not empty", async () => {
    client.cloneApplicationData.mockRejectedValue(
      new ConnectError("target is not empty", Code.FailedPrecondition),
    );

    const result = await runCommand(cloneCommand, [...baseArgs, "--copy-idp-users"], { deps });

    const suggestion = (result.error as { suggestion?: string }).suggestion;
    expect(suggestion).toContain("does not remove IdP users: with --copy-idp-users");
    expect(suggestion).toContain("separately");
    expect(suggestion).not.toContain("--copy-files");
  });

  test.each([
    {
      namespaces: "owned and external namespaces",
      db: {
        "app-db": { files: [] },
        "shared-db": { external: true },
        "ledger-db": { external: true },
      },
      commands: [
        "tailor tailordb truncate --all --workspace-id=dst --profile=staging --config=custom.ts",
        "tailor tailordb truncate --namespace=shared-db --workspace-id=dst --profile=staging",
        "tailor tailordb truncate --namespace=ledger-db --workspace-id=dst --profile=staging",
      ],
      phrases: [
        "To empty the application's",
        "external namespace (shared-db, ledger-db) already contains data",
        "in the project that owns it, adding --config",
        "does not remove IdP users",
      ],
    },
    {
      namespaces: "only an external namespace",
      db: { "shared-db": { external: true } },
      commands: [
        "tailor tailordb truncate --namespace=shared-db --workspace-id=dst --profile=staging",
      ],
      phrases: [
        "external namespace (shared-db) already contains data",
        "in the project that owns it, adding --config",
        "does not remove IdP users",
      ],
    },
    {
      namespaces: "only an owned namespace",
      db: { "app-db": { files: [] } },
      commands: [
        "tailor tailordb truncate --all --workspace-id=dst --profile=staging --config=custom.ts",
      ],
      phrases: ["To empty the application's", "does not remove IdP users"],
    },
    {
      namespaces: "no namespace",
      db: undefined,
      commands: [],
      phrases: ["exposes no TailorDB namespace"],
    },
  ])(
    "suggests the truncate commands that empty the target for a config with $namespaces",
    async ({ db, commands, phrases }) => {
      platformLoginForTest({ profiles: { staging: { workspaceId: testWorkspaceId } } });
      configLoader.loadConfigFile.mockResolvedValue({
        kind: "config",
        config: { name: "config-app", path: "/project/custom.ts", db },
        plugins: [],
      });
      client.cloneApplicationData.mockRejectedValue(
        new ConnectError("target is not empty", Code.FailedPrecondition),
      );

      const result = await runCommand(
        cloneCommand,
        ["--from", "src", "--to", "dst", "--yes", "--config", "custom.ts", "--profile", "staging"],
        { deps },
      );

      const suggestion = (result.error as { suggestion?: string }).suggestion ?? "";
      expect([...suggestion.matchAll(/`([^`]+)`/g)].map(([, command]) => command)).toEqual(
        commands,
      );
      expect(
        suggestion.match(
          /To empty the application's|external namespace \([^)]*\) already contains data|in the project that owns it, adding --config|does not remove IdP users|exposes no TailorDB namespace/g,
        ),
      ).toEqual(phrases);
    },
  );

  test("carries the given config into the deploy suggestion when the target has no application", async () => {
    client.getApplication.mockRejectedValue(new ConnectError("not found", Code.NotFound));

    const result = await runCommand(
      cloneCommand,
      ["--from", "src", "--to", "dst", "--yes", "--config", "custom.ts"],
      { deps },
    );

    expect(result.error).toMatchObject({
      next: { command: "tailor", args: ["deploy", "--workspace-id=dst", "--config=custom.ts"] },
    });
  });

  test("suggests checking --from, --to and --name on NotFound", async () => {
    client.cloneApplicationData.mockRejectedValue(
      new ConnectError("source application not found", Code.NotFound),
    );

    const result = await runCommand(cloneCommand, baseArgs, { deps });

    expect(result.error).toMatchObject({
      code: "DATA_CLONE_NOT_FOUND",
      message: "source application not found",
    });
    expect((result.error as { suggestion?: string }).suggestion).toContain("--from");
  });

  test("passes --copy-files and --copy-idp-users to the request fields", async () => {
    await runCommand(cloneCommand, [...baseArgs, "--copy-files", "--copy-idp-users"], { deps });

    expect(client.cloneApplicationData).toHaveBeenCalledWith(
      expect.objectContaining({ copyFiles: true, copyIdpUsers: true }),
    );
  });

  test("fails with the error message when the operation FAILED", async () => {
    client.getCloneApplicationDataOperation.mockResolvedValue({
      status: CloneOperationStatus.FAILED,
      errorMessage: "disk full",
    });

    const result = await runCommand(cloneCommand, baseArgs, { deps });

    expect(result.exitCode).not.toBe(0);
    expect(String(result.error?.message ?? result.error)).toContain("disk full");
    expect(result.error).toMatchObject({ code: "DATA_CLONE_FAILED" });
  });

  test("fails instead of waiting on an unexpected operation status", async () => {
    client.getCloneApplicationDataOperation.mockResolvedValue({
      status: CloneOperationStatus.UNSPECIFIED,
      errorMessage: "",
    });

    const result = await runCommand(cloneCommand, baseArgs, { deps });

    expect(result.exitCode).not.toBe(0);
    expect(client.getCloneApplicationDataOperation).toHaveBeenCalledTimes(1);
  });

  test("sends status checks without a request timeout", async () => {
    await runCommand(cloneCommand, baseArgs, { deps });

    const [, callOptions] = client.getCloneApplicationDataOperation.mock.calls[0] as [
      unknown,
      { timeoutMs: number } | undefined,
    ];
    expect(callOptions).toBeUndefined();
  });

  test("only starts the clone and exits without checking the status with --no-wait", async () => {
    const result = await runCommand(cloneCommand, [...baseArgs, "--no-wait"], { deps });

    expect(result.exitCode).toBe(0);
    expect(client.cloneApplicationData).toHaveBeenCalledOnce();
    expect(client.getCloneApplicationDataOperation).not.toHaveBeenCalled();
  });

  test("fails without checking the status when the operation ID is empty", async () => {
    client.cloneApplicationData.mockResolvedValue({ operationId: "" });

    const result = await runCommand(cloneCommand, baseArgs, { deps });

    expect(result.exitCode).not.toBe(0);
    expect(client.getCloneApplicationDataOperation).not.toHaveBeenCalled();
  });

  test("fails with DATA_CLONE_UNAVAILABLE when the platform does not support clone", async () => {
    client.cloneApplicationData.mockRejectedValue(new ConnectError("nope", Code.Unimplemented));

    const result = await runCommand(cloneCommand, baseArgs, { deps });

    expect(result.error).toMatchObject({ code: "DATA_CLONE_UNAVAILABLE" });
  });

  test("fails without calling the API when the source and target workspaces are the same", async () => {
    const result = await runCommand(
      cloneCommand,
      ["--from", "same", "--to", "same", "--name", "my-app", "--yes"],
      { deps },
    );

    expect(result.exitCode).not.toBe(0);
    expect(client.cloneApplicationData).not.toHaveBeenCalled();
  });

  describe("workspace config", () => {
    async function writeWorkspaceConfig(apps: string): Promise<string> {
      const dir = tempDirForTest("tailor-clone-");
      const configPath = path.join(dir, "tailor.config.ts");
      fs.writeFileSync(
        configPath,
        brandedDefault(
          "workspace-config",
          `{
            db: {
              "customer-db": { files: [] },
              "order-db": { files: [] },
              "ledger-db": { files: [] },
            },
            auth: { "shop-auth": { name: "shop-auth" } },
            apps: ${apps},
          }`,
        ),
      );
      const actual = await vi.importActual<typeof ConfigLoader>("#/cli/config/config-loader");
      configLoader.loadConfigFile.mockImplementation(actual.loadConfigFile);
      return configPath;
    }

    test("asks for --name without calling the API when the config defines several applications", async () => {
      const configPath = await writeWorkspaceConfig(
        `{ shop: { db: ["customer-db"] }, backoffice: { db: ["order-db"] } }`,
      );

      const result = await runCommand(
        cloneCommand,
        ["--from", "src", "--to", "dst", "--yes", "--config", configPath],
        { deps },
      );

      expect(result.error).toMatchObject({
        code: "CONFIG_APP_REQUIRED",
        suggestion: expect.stringContaining("--name"),
      });
      expect(client.getApplication).not.toHaveBeenCalled();
      expect(client.cloneApplicationData).not.toHaveBeenCalled();
    });

    test("asks for an application when the config defines none", async () => {
      const configPath = await writeWorkspaceConfig(`{}`);

      const result = await runCommand(
        cloneCommand,
        ["--from", "src", "--to", "dst", "--yes", "--config", configPath],
        { deps },
      );

      expect(result.error).toMatchObject({
        code: "CONFIG_APP_REQUIRED",
        message: "The config defines no application.",
        suggestion: "Add an application under apps.",
      });
      expect(client.cloneApplicationData).not.toHaveBeenCalled();
    });

    test("clones the only application of the config when --name is omitted", async () => {
      const configPath = await writeWorkspaceConfig(`{ shop: { db: ["customer-db"] } }`);

      const result = await runCommand(
        cloneCommand,
        ["--from", "src", "--to", "dst", "--yes", "--config", configPath],
        { deps },
      );

      expect(result.exitCode).toBe(0);
      expect(client.cloneApplicationData).toHaveBeenCalledWith(
        expect.objectContaining({ sourceApplicationName: "shop", targetApplicationName: "shop" }),
      );
    });

    test("suggests truncating only the namespaces the application exposes", async () => {
      const configPath = await writeWorkspaceConfig(
        `{ shop: { db: ["customer-db", "order-db"] } }`,
      );
      client.cloneApplicationData.mockRejectedValue(
        new ConnectError("target is not empty", Code.FailedPrecondition),
      );

      const result = await runCommand(
        cloneCommand,
        ["--from", "src", "--to", "dst", "--yes", "--config", configPath],
        { deps },
      );

      const suggestion = (result.error as { suggestion?: string }).suggestion;
      expect(suggestion).toContain("tailordb truncate --namespace=customer-db");
      expect(suggestion).toContain("tailordb truncate --namespace=order-db");
      expect(suggestion).not.toContain("--all");
      expect(suggestion).not.toContain("ledger-db");
    });

    test("suggests no truncate when the application exposes no TailorDB namespace", async () => {
      const configPath = await writeWorkspaceConfig(`{ shop: { db: [], auth: "shop-auth" } }`);
      client.cloneApplicationData.mockRejectedValue(
        new ConnectError("target is not empty", Code.FailedPrecondition),
      );

      const result = await runCommand(
        cloneCommand,
        ["--from", "src", "--to", "dst", "--yes", "--config", configPath],
        { deps },
      );

      const suggestion = (result.error as { suggestion?: string }).suggestion;
      expect(suggestion).not.toContain("To empty the application's TailorDB namespaces");
      expect(suggestion).toContain("--copy-idp-users");
    });
  });
});
