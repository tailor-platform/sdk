import * as fs from "node:fs";
import { runCommand } from "@politty/zod";
import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { platformLoginForTest, testWorkspaceId } from "#/cli/test-helpers/platform-login";
import { brandedDefault } from "#/cli/test-helpers/workspace-config";
import { apiCommand } from "./index";

const apiCallMock = vi.hoisted(() => vi.fn());
vi.mock("./api-call", () => ({ apiCall: apiCallMock }));

const WORKSPACE_CONFIG = `import { defineAuth, defineIdp } from "@tailor-platform/sdk";
${brandedDefault(
  "workspace-config",
  `{
  db: {
    "main-db": { files: ["./db/main/*.ts"] },
    "archive-db": { files: ["./db/archive/*.ts"] },
  },
  resolver: { "main-pipeline": { files: ["./resolvers/*.ts"] } },
  auth: { "main-auth": defineAuth("main-auth", { machineUsers: { admin: {} } }) },
  idp: { "main-idp": defineIdp("main-idp", { clients: ["web"] }) },
  apps: { shop: { db: ["main-db"], resolver: ["main-pipeline"], auth: "main-auth", idp: ["main-idp"] } },
}`,
)}
`;

describe("api with a workspace config", () => {
  let dir: string;
  let configPath: string;

  beforeEach(() => {
    dir = tempDirForTest(".workspace-api-", { parent: import.meta.dirname });
    configPath = path.join(dir, "tailor.config.ts");
    fs.writeFileSync(configPath, WORKSPACE_CONFIG);
    vi.stubEnv("TAILOR_PLATFORM_PROFILE", "");
    vi.stubEnv("TAILOR_PLATFORM_WORKSPACE_ID", "d9d0d1e0-1f2a-4b3c-8d4e-5f6a7b8c9d0e");
    apiCallMock.mockResolvedValue({ status: 200, data: {} });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    apiCallMock.mockReset();
  });

  test.each([
    ["GetAuthService", "main-auth"],
    ["GetIdPService", "main-idp"],
    ["GetPipelineService", "main-pipeline"],
    ["ListTailorDBTypes", undefined],
  ])("sets namespaceName of %s to %s, the only service of its kind", async (endpoint, ns) => {
    using _stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    const result = await runCommand(apiCommand, [endpoint, "--config", configPath]);

    expect(result.success).toBe(true);
    const [{ body }] = apiCallMock.mock.calls[0] as [{ body: string }];
    expect(JSON.parse(body).namespaceName).toBe(ns);
  });
});

describe("the workspace api calls an endpoint for", () => {
  beforeEach(() => {
    apiCallMock.mockReset().mockResolvedValue({ status: 200, data: {} });
  });

  test.each([
    { profile: "staging", code: "PROFILE_WORKSPACE_CONFLICT" },
    { profile: "stagng", code: "PROFILE_NOT_FOUND" },
  ])("sends no request with --profile $profile: $code", async ({ profile, code }) => {
    platformLoginForTest({
      workspaceId: testWorkspaceId,
      profiles: { staging: { workspaceId: "22222222-2222-4222-8222-222222222222" } },
    });

    const result = await runCommand(apiCommand, ["DeleteWorkspace", "-p", profile]);

    expect(result.error).toMatchObject({ code });
    expect(apiCallMock).not.toHaveBeenCalled();
  });

  test("leaves workspaceId out of the body when nothing names a workspace", async () => {
    platformLoginForTest();
    using _stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    await runCommand(apiCommand, ["GetApplication", "-f", "applicationName=shop"]);

    expect(apiCallMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ body: '{"applicationName":"shop"}' }),
    );
  });
});
