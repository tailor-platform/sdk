import * as fs from "node:fs";
import { MethodOptions_IdempotencyLevel } from "@bufbuild/protobuf/wkt";
import { type AnyCommand, runCommand } from "@politty/zod";
import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { type FakeCliDeps, fakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { deployLockRpcs, heldDeployLock } from "#/cli/test-helpers/deploy-lock";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import {
  operatorMethodsCalledIn,
  operatorMethodsCalledUnder,
} from "#/cli/test-helpers/operator-methods";
import {
  platformLoginForTest,
  testProfileToken,
  testWorkspaceId,
} from "#/cli/test-helpers/platform-login";
import { silenceLogger } from "#/cli/test-helpers/silence-logger";
import { listSourceFiles } from "#/cli/test-helpers/source-files";
import { logger } from "#/cli/ui/logger";
import { deleteAuthConnectionCommand } from "./authconnection/delete";
import { resyncSecretCommand } from "./idpclient/resync-secret";
import { rotateSecretCommand } from "./idpclient/rotate-secret";
import { createSecretCommand } from "./secret/create";
import { deleteSecretCommand } from "./secret/delete";
import { updateSecretCommand } from "./secret/update";
import { deleteCommand as deleteVaultCommand } from "./secret/vault/delete";
import { deployCommand as deployStaticWebsiteCommand } from "./staticwebsite/deploy";

const vaultSecret = ["--vault-name", "api-keys", "--name", "stripe"];
const idpClient = { name: "web", clientId: "client-id", clientSecret: "current-client-secret" };

function platformClient() {
  return mockOperatorClient({
    ...deployLockRpcs(),
    getMetadata: { metadata: { labels: {} } },
    createSecretManagerSecret: {},
    updateSecretManagerSecret: {},
    deleteSecretManagerSecret: {},
    deleteSecretManagerVault: {},
    getSecretManagerVault: { vault: { name: "idp-idp-web" } },
    deleteAuthConnection: {},
    listAuthServices: { authServices: [{ namespace: { name: "auth" } }], nextPageToken: "" },
    listAuthIDPConfigs: {
      idpConfigs: [
        {
          name: "builtin",
          config: {
            config: {
              case: "oidc",
              value: {
                clientIdKey: idpClient.clientId,
                clientSecretKey: { vaultName: "idp-idp-web", secretKey: "client-secret-idp-web" },
              },
            },
          },
        },
      ],
      nextPageToken: "",
    },
    getIdPClient: { client: idpClient },
    rotateIdPClientSecret: { client: idpClient },
    createDeployment: { deploymentId: "deployment-1" },
    uploadFile: async (requests) => {
      for await (const _request of requests) {
        // Drain the stream as the Platform does.
      }
      return {};
    },
    publishDeployment: { url: "https://site.example" },
  });
}

type Method =
  | "createDeployment"
  | "createSecretManagerSecret"
  | "deleteAuthConnection"
  | "deleteSecretManagerSecret"
  | "deleteSecretManagerVault"
  | "rotateIdPClientSecret"
  | "updateSecretManagerSecret";

const COMMANDS: ReadonlyArray<{
  operation: string;
  command: AnyCommand;
  args: (siteDir: string) => string[];
  writes: Method;
}> = [
  {
    operation: "secret create",
    command: createSecretCommand,
    args: () => [...vaultSecret, "--value", "sk_live", "--yes"],
    writes: "createSecretManagerSecret",
  },
  {
    operation: "secret update",
    command: updateSecretCommand,
    args: () => [...vaultSecret, "--value", "sk_live", "--yes"],
    writes: "updateSecretManagerSecret",
  },
  {
    operation: "secret delete",
    command: deleteSecretCommand,
    args: () => [...vaultSecret, "--yes"],
    writes: "deleteSecretManagerSecret",
  },
  {
    operation: "secret vault delete",
    command: deleteVaultCommand,
    args: () => ["--name", "api-keys", "--yes"],
    writes: "deleteSecretManagerVault",
  },
  {
    operation: "authconnection delete",
    command: deleteAuthConnectionCommand,
    args: () => ["--name", "google", "--yes"],
    writes: "deleteAuthConnection",
  },
  {
    operation: "idpclient rotate-secret",
    command: rotateSecretCommand,
    args: () => ["idp/web", "--yes"],
    writes: "rotateIdPClientSecret",
  },
  {
    operation: "idpclient resync-secret",
    command: resyncSecretCommand,
    args: () => ["idp/web"],
    writes: "updateSecretManagerSecret",
  },
  {
    operation: "staticwebsite deploy",
    command: deployStaticWebsiteCommand,
    args: (siteDir) => ["--name", "site", "--dir", siteDir],
    writes: "createDeployment",
  },
];

describe.each(COMMANDS)("tailor $operation", ({ operation, command, args, writes }) => {
  let client: ReturnType<typeof platformClient>;
  let deps: FakeCliDeps;
  let siteDir: string;

  beforeEach(() => {
    platformLoginForTest({ profiles: { staging: { workspaceId: testWorkspaceId } } });
    client = platformClient();
    deps = fakeCliDeps({ client });
    siteDir = tempDirForTest("deploy-lock-command-");
    fs.writeFileSync(path.join(siteDir, "index.html"), "<html></html>");
  });

  test("writes only while it holds the deploy lock, taken with the login of --profile, waiting for it as long as --lock-wait-timeout says", async () => {
    using _logger = silenceLogger("info", "warn", "success", "out", "log");
    vi.useFakeTimers({ toFake: ["Date", "hrtime"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    client.acquireDeployLock.mockRejectedValueOnce(heldDeployLock());
    const argv = [...args(siteDir), "--profile", "staging"];

    const refused = await runCommand(command, argv, { deps });

    expect(refused.error).toMatchObject({ code: "DEPLOY_LOCK_HELD" });
    expect(client[writes]).not.toHaveBeenCalled();
    expect(logger.info).not.toHaveBeenCalled();

    client.acquireDeployLock.mockRejectedValueOnce(heldDeployLock());
    const waited = await runCommand(command, [...argv, "--lock-wait-timeout", "100ms"], { deps });

    expect(waited.error).toBeUndefined();
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("alice@example.com"));
    expect(client.acquireDeployLock).toHaveBeenCalledTimes(3);
    expect(client.acquireDeployLock).toHaveBeenLastCalledWith(
      expect.objectContaining({ workspaceId: testWorkspaceId, operation }),
      expect.anything(),
    );
    const acquired = client.acquireDeployLock.mock.invocationCallOrder[2]!;
    const wrote = client[writes].mock.invocationCallOrder[0]!;
    expect(wrote).toBeGreaterThan(acquired);
    expect(client.releaseDeployLock.mock.invocationCallOrder[0]).toBeGreaterThan(wrote);
    const tokens = deps.initOperatorClient.mock.calls.map(([token]) => token);
    expect(new Set(tokens)).toEqual(new Set([testProfileToken("staging")]));
  });
});

describe("the commands that change what tailor deploy manages", () => {
  const UNLOCKED: ReadonlyMap<string, string> = new Map([
    ["idpclient/vault.ts", "rotate-secret.ts and resync-secret.ts call it under the lock"],
    ["secret/vault/create.ts", "a new vault belongs to no config, and an existing one is refused"],
    ["tailordb/migrate/snapshot-apply.ts", "sync.ts calls it under the lock"],
    ["workflow/resume.ts", "resumes an execution and changes no resource"],
  ]);

  const TAKES_LOCK =
    /\b(withDeployLock|withCommandDeployLock|withWorkspaceDeployLock|withSecretWrite)\(/;

  test("take the deploy lock somewhere in the file, or are listed with the reason they do not", () => {
    const written = new Set(
      operatorMethodsCalledUnder(path.resolve(import.meta.dirname, "../deploy"))
        .filter(({ idempotency }) => idempotency !== MethodOptions_IdempotencyLevel.NO_SIDE_EFFECTS)
        .map(({ name }) => name),
    );
    expect(written).toContain("UpdateSecretManagerSecret");

    const unlocked = listSourceFiles(import.meta.dirname)
      .filter((file) => {
        const source = fs.readFileSync(file, "utf8");
        const writes = operatorMethodsCalledIn(source).some(({ name }) => written.has(name));
        return writes && !TAKES_LOCK.test(source);
      })
      .map((file) => path.relative(import.meta.dirname, file));

    expect(unlocked.toSorted()).toEqual([...UNLOCKED.keys()]);
  });
});
