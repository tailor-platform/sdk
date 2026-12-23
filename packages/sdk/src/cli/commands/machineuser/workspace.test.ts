import * as fs from "node:fs";
import { create } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError } from "@connectrpc/connect";
import { runCommand } from "@politty/zod";
import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import { MachineUserSummarySchema } from "@tailor-platform/tailor-proto/auth_resource_pb";
import { PageDirection } from "@tailor-platform/tailor-proto/resource_pb";
import * as path from "pathe";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { collectWarnings } from "#/cli/errors/warnings";
import { captureStdout } from "#/cli/test-helpers/capture-output";
import { fakeCliDeps, type FakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import {
  machineUserTokenRoute,
  platformHttpForTest,
  type PlatformHttpRequest,
} from "#/cli/test-helpers/platform-http";
import { platformLoginForTest, testWorkspaceId } from "#/cli/test-helpers/platform-login";
import { silenceLogger } from "#/cli/test-helpers/silence-logger";
import { brandedDefault, writeWorkspaceProject } from "#/cli/test-helpers/workspace-config";
import { logger } from "#/cli/ui/logger";
import { listCommand, listMachineUsersWith, type MachineUserInfo } from "./list";
import { getMachineUserTokenWith } from "./token";

type DeployedMachineUsers = Record<string, Array<{ name: string; createdAt: string }>>;

const DEPLOYED: DeployedMachineUsers = {
  "corp-auth": [
    { name: "admin", createdAt: "2024-01-01T00:00:00.000Z" },
    { name: "seeder", createdAt: "2024-03-01T00:00:00.000Z" },
  ],
  "partner-auth": [{ name: "admin", createdAt: "2024-02-01T00:00:00.000Z" }],
};

const APPLICATIONS: Record<string, string> = {
  shop: "corp-auth",
  backoffice: "corp-auth",
  partner: "partner-auth",
  ops: "ops-auth",
};

function workspaceClient(deployed: DeployedMachineUsers = DEPLOYED) {
  return mockOperatorClient({
    listAuthMachineUsers: async ({ authNamespace, pageDirection, pageSize }) => {
      const users = deployed[authNamespace ?? ""];
      if (!users) throw new ConnectError("namespace does not exist", Code.NotFound);
      const ordered = pageDirection === PageDirection.DESC ? users.toReversed() : users;
      return {
        machineUsers: ordered.slice(0, pageSize).map(({ name, createdAt }) =>
          create(MachineUserSummarySchema, {
            id: `${authNamespace}-${name}`,
            name,
            clientId: `${authNamespace}-${name}`,
            createdAt: timestampFromDate(new Date(createdAt)),
          }),
        ),
        nextPageToken: "",
      };
    },
    getAuthMachineUser: async ({ authNamespace, name }) => {
      if (!deployed[authNamespace ?? ""]?.some((user) => user.name === name)) {
        throw new ConnectError("machine user not found", Code.NotFound);
      }
      return {
        machineUser: { name, clientId: `${authNamespace}-${name}`, clientSecret: "secret" },
      };
    },
    getApplication: async ({ applicationName }) => {
      const authNamespace = APPLICATIONS[applicationName ?? ""];
      if (!authNamespace) throw new ConnectError("application not found", Code.NotFound);
      return {
        application: {
          name: applicationName,
          authNamespace,
          url: `https://${applicationName}.example`,
        },
      };
    },
  });
}

const qualifiedNames = (users: MachineUserInfo[]) =>
  users.map(({ authNamespace, name }) => `${authNamespace}/${name}`);

const tokenRequests = (requests: PlatformHttpRequest[]) =>
  requests.map(({ url, body }) => {
    const form = new URLSearchParams(body);
    return {
      url: url.href,
      clientId: form.get("client_id"),
      clientSecret: form.get("client_secret"),
    };
  });

describe("machineuser with a workspace config", () => {
  let dir: string;
  let configPath: string;
  let deps: FakeCliDeps;
  let httpRequests: PlatformHttpRequest[];

  beforeEach(() => {
    dir = tempDirForTest(".workspace-machineuser-", { parent: import.meta.dirname });
    configPath = writeWorkspaceProject(dir);
    platformLoginForTest({ workspaceId: testWorkspaceId });
    httpRequests = platformHttpForTest(machineUserTokenRoute("machine-token"));
    vi.stubEnv("TAILOR_PLATFORM_PROFILE", "");
    vi.stubEnv("TAILOR_PLATFORM_MACHINE_USER_NAME", "");
    silenceLogger("log", "info", "success", "debug");
    deps = fakeCliDeps({ client: workspaceClient() });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  describe("list", () => {
    test("lists the machine users of every Auth service, ordered together by creation", async () => {
      const users = await listMachineUsersWith(deps, { configPath, order: "desc" });

      expect(qualifiedNames(users)).toEqual([
        "corp-auth/seeder",
        "partner-auth/admin",
        "corp-auth/admin",
      ]);
    });

    test("applies --limit to the combined list", async () => {
      using stdout = captureStdout();
      using _json = jsonMode();

      const result = await runCommand(
        listCommand,
        ["--config", configPath, "--order", "asc", "--limit", "2"],
        { deps },
      );

      expect(result.success).toBe(true);
      expect(qualifiedNames(JSON.parse(stdout.output))).toEqual([
        "corp-auth/admin",
        "partner-auth/admin",
      ]);
    });

    test("shows the Auth service of each machine user in table output", async () => {
      let output = "";
      using _stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
        output += String(chunk);
        return true;
      });

      const result = await runCommand(listCommand, ["--config", configPath], { deps });

      expect(result.success).toBe(true);
      expect(output).toMatch(/│\s+authNamespace\s+│/);
      expect(output).toContain("partner-auth");
    });

    test("skips an Auth service that is not deployed yet, returning a warning that names it", async () => {
      deps.initOperatorClient.mockResolvedValue(
        workspaceClient({ "corp-auth": DEPLOYED["corp-auth"]! }),
      );
      using warn = vi.spyOn(logger, "warn").mockImplementation(() => {});

      const { value: users, warnings } = await collectWarnings(() =>
        listMachineUsersWith(deps, { configPath, order: "asc" }),
      );

      const message =
        'Skipped the machine users of Auth service "partner-auth", which is not deployed yet.';
      expect(qualifiedNames(users)).toEqual(["corp-auth/admin", "corp-auth/seeder"]);
      expect(warn.mock.calls).toEqual([[message]]);
      expect(warnings).toEqual([
        { type: "authServiceNotDeployed", message, context: { namespace: "partner-auth" } },
      ]);
    });
  });

  describe("token", () => {
    test("fetches the token from the first application on the Auth service that defines the machine user", async () => {
      await expect(
        getMachineUserTokenWith(deps, { configPath, name: "seeder" }),
      ).resolves.toMatchObject({
        accessToken: "machine-token",
      });

      expect(tokenRequests(httpRequests)).toEqual([
        {
          url: "https://shop.example/oauth2/token",
          clientId: "corp-auth-seeder",
          clientSecret: "secret",
        },
      ]);
    });

    test("takes a machine user qualified by its Auth service", async () => {
      await getMachineUserTokenWith(deps, { configPath, name: "partner-auth/admin" });

      expect(tokenRequests(httpRequests)).toEqual([
        {
          url: "https://partner.example/oauth2/token",
          clientId: "partner-auth-admin",
          clientSecret: "secret",
        },
      ]);
    });

    test("rejects a machine user name that several Auth services define", async () => {
      await expect(
        getMachineUserTokenWith(deps, { configPath, name: "admin" }),
      ).rejects.toMatchObject({
        code: "MACHINE_USER_AMBIGUOUS",
      });
      expect(httpRequests).toEqual([]);
    });

    test("stops when no application uses the Auth service of the machine user", async () => {
      const opsConfigPath = path.join(dir, "ops.config.ts");
      fs.writeFileSync(
        opsConfigPath,
        `import { defineAuth } from "@tailor-platform/sdk";
${brandedDefault(
  "workspace-config",
  `{
  auth: {
    "corp-auth": defineAuth("corp-auth", { machineUsers: { admin: {} } }),
    "ops-auth": defineAuth("ops-auth", { machineUsers: { robot: {} } }),
  },
  apps: { shop: { auth: "corp-auth" } },
}`,
)}
`,
      );

      await expect(
        getMachineUserTokenWith(deps, { configPath: opsConfigPath, name: "robot" }),
      ).rejects.toMatchObject({
        code: "MACHINE_USER_TOKEN_APP_NOT_FOUND",
        context: { applications: ["shop"] },
      });
      expect(httpRequests).toEqual([]);
    });
  });
});
