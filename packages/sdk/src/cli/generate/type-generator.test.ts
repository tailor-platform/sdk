// oxlint-disable typescript/no-deprecated -- Cover the deprecated attributeList until it is removed.
import * as fs from "node:fs";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { collectWarnings } from "#/cli/errors/warnings";
import { captureStderr, captureStdoutStream } from "#/cli/test-helpers/capture-output";
import { loadedWorkspace } from "#/cli/test-helpers/workspace-config";
import { logger } from "#/cli/ui/logger";
import { defineWorkspace } from "#/configure/config/workspace";
import { defineAIGateway } from "#/configure/services/aigateway/index";
import { defineAuth } from "#/configure/services/auth/index";
import { defineIdp } from "#/configure/services/idp/index";
import { defineSecretManager } from "#/configure/services/secrets/index";
import { db } from "#/configure/services/tailordb/schema";
import { t } from "#/configure/types/type";
import {
  extractAttributesFromConfig,
  generateTypeDefinition,
  generateTypeDefinitionFromConfig,
  generateTypeDefinitionFromWorkspace,
  generateUserTypes,
  generateWorkspaceUserTypes,
  resolveTypeDefinitionPath,
} from "./type-generator";

describe("generateTypeDefinition", () => {
  test.each<{
    name: string;
    input: Parameters<typeof generateTypeDefinition>[0];
    expected: string[];
  }>([
    {
      name: "generates Attributes interface",
      input: {
        attributes: { role: { type: '"MANAGER" | "STAFF"' }, isActive: { type: "boolean" } },
      },
      expected: ["interface Attributes", 'role: "MANAGER" | "STAFF"', "isActive: boolean"],
    },
    {
      name: "generates optional key for an optional-field-derived attribute",
      input: { attributes: { nickname: { type: "string", optional: true } } },
      expected: ["nickname?: string;"],
    },
    {
      name: "generates empty Attributes when no attributes",
      input: {},
      expected: ["interface Attributes {}"],
    },
    {
      name: "includes proper file header and structure",
      input: {},
      expected: [
        "// This file is auto-generated",
        'declare module "@tailor-platform/sdk"',
        "export {};",
      ],
    },
    {
      name: "generates empty IdpNameRegistry when no idps provided",
      input: {},
      expected: ["interface IdpNameRegistry {}"],
    },
    {
      name: "generates IdpNameRegistry with idp names",
      input: { idpNames: ["primary-idp", "backoffice"] },
      expected: ["interface IdpNameRegistry", '"primary-idp": true;', "backoffice: true;"],
    },
  ])("should $name", ({ input, expected }) => {
    const result = generateTypeDefinition(input);
    for (const substring of expected) {
      expect(result).toContain(substring);
    }
  });

  test("should generate Env interface with value types", () => {
    const env = {
      hoge: 1,
      fuga: "hello",
      piyo: true,
    };

    const result = generateTypeDefinition({ env });

    expect(result).toContain("interface Env");
    expect(result).toContain("hoge: number;");
    expect(result).toContain("fuga: string;");
    expect(result).toContain("piyo: boolean;");
  });

  test("should never emit env values into the generated file", () => {
    const result = generateTypeDefinition({
      env: {
        TOKEN: "xoxb-must-not-leak",
        RETRIES: 3,
        ENABLED: false,
      },
    });

    expect(result).not.toContain("xoxb-must-not-leak");
    expect(result).not.toContain("RETRIES: 3");
    expect(result).not.toContain("ENABLED: false");
  });

  test("should quote env keys that are not valid identifiers", () => {
    const result = generateTypeDefinition({
      env: {
        "API-BASE": "https://example.com",
        appName: "my-app",
      },
    });

    expect(result).toContain('"API-BASE": string;');
    // Valid identifiers stay unquoted (matches formatter output)
    expect(result).toContain("appName: string;");
    expect(result).not.toContain('"appName"');
  });

  test("should generate empty Env interface when no env provided", () => {
    const result = generateTypeDefinition({});

    expect(result).toContain("interface Env {}");
  });

  test("should generate empty MachineUserNameRegistry when no machine users provided", () => {
    const result = generateTypeDefinition({});

    expect(result).toContain("interface MachineUserNameRegistry {}");
    expect(result).not.toContain('declare module "@tailor-platform/sdk/cli"');
  });

  test("should generate MachineUserNameRegistry with machine user names", () => {
    const result = generateTypeDefinition({ machineUserNames: ["manager-machine-user", "kiosk"] });

    expect(result).toContain("interface MachineUserNameRegistry");
    expect(result).not.toContain('declare module "@tailor-platform/sdk/cli"');
    // Names with hyphens are quoted
    expect(result).toContain('"manager-machine-user": true;');
    // Valid identifiers are emitted unquoted (matches formatter output)
    expect(result).toContain("kiosk: true;");
    expect(result).not.toContain('"kiosk": true;');
  });

  test("should generate empty ConnectionNameRegistry when no connections provided", () => {
    const result = generateTypeDefinition({});

    expect(result).toContain("interface ConnectionNameRegistry {}");
  });

  test("should generate ConnectionNameRegistry with connection names", () => {
    const result = generateTypeDefinition({ connectionNames: ["google-oauth", "ms365-oauth"] });

    expect(result).toContain("interface ConnectionNameRegistry");
    expect(result).toContain('"google-oauth": true;');
    expect(result).toContain('"ms365-oauth": true;');
  });

  test("should generate empty AIGatewayNameRegistry when no AI Gateways provided", () => {
    const result = generateTypeDefinition({});

    expect(result).toContain("interface AIGatewayNameRegistry {}");
  });

  test("should generate AIGatewayNameRegistry with AI Gateway names", () => {
    const result = generateTypeDefinition({ aiGatewayNames: ["my-aigateway", "second-gateway"] });

    expect(result).toContain("interface AIGatewayNameRegistry");
    expect(result).toContain('"my-aigateway": true;');
    expect(result).toContain('"second-gateway": true;');
  });

  test("should generate empty SecretVaultNameRegistry when no secrets provided", () => {
    const result = generateTypeDefinition({});

    expect(result).toContain("interface SecretVaultNameRegistry {}");
  });

  test("should generate SecretVaultNameRegistry with vault -> secret name unions", () => {
    const result = generateTypeDefinition({
      secretVaultNames: {
        "api-keys": ["stripe-secret-key", "sendgrid-api-key"],
        database: ["analytics-connection-string"],
      },
    });

    expect(result).toContain("interface SecretVaultNameRegistry");
    expect(result).toContain('"api-keys": "stripe-secret-key" | "sendgrid-api-key";');
    expect(result).toContain('database: "analytics-connection-string";');
  });

  test("should generate never for a vault with no secret names", () => {
    const result = generateTypeDefinition({ secretVaultNames: { empty: [] } });

    expect(result).toContain("empty: never;");
  });
});

describe("resolveTypeDefinitionPath", () => {
  const originalEnv = process.env.TAILOR_DTS_PATH;

  beforeEach(() => {
    delete process.env.TAILOR_DTS_PATH;
  });

  afterEach(() => {
    if (originalEnv !== undefined) {
      process.env.TAILOR_DTS_PATH = originalEnv;
    } else {
      delete process.env.TAILOR_DTS_PATH;
    }
  });

  test("should default to tailor.d.ts next to config file", () => {
    const result = resolveTypeDefinitionPath("/project/tailor.config.ts");
    expect(result).toBe(path.resolve("/project", "tailor.d.ts"));
  });

  test("should use TAILOR_DTS_PATH when set to an absolute path", () => {
    process.env.TAILOR_DTS_PATH = "/custom/output/types.d.ts";
    const result = resolveTypeDefinitionPath("/project/tailor.config.ts");
    expect(result).toBe("/custom/output/types.d.ts");
  });

  test("should resolve TAILOR_DTS_PATH relative to cwd when relative", () => {
    process.env.TAILOR_DTS_PATH = "custom/types.d.ts";
    const result = resolveTypeDefinitionPath("/project/tailor.config.ts");
    expect(result).toBe(path.resolve("custom/types.d.ts"));
  });
});

describe("extractAttributesFromConfig + generateTypeDefinition", () => {
  test("renders machineUserAttributes into Attributes", () => {
    const config = {
      name: "test-app",
      auth: defineAuth("auth", {
        machineUserAttributes: {
          role: t.enum(["ADMIN", "WORKER"]),
          roles: t.enum(["ADMIN", "WORKER"], { array: true }),
          isActive: t.bool(),
          tags: t.string({ array: true }),
          nickname: t.string({ optional: true }),
        },
        machineUsers: {
          admin: {
            attributes: {
              role: "ADMIN",
              roles: ["ADMIN"],
              isActive: true,
              tags: ["root"],
            },
          },
        },
      }),
    };

    const { attributes } = extractAttributesFromConfig(config);
    const content = generateTypeDefinition({ attributes });

    expect(content).toContain('role: "ADMIN" | "WORKER";');
    expect(content).toContain('roles: ("ADMIN" | "WORKER")[];');
    expect(content).toContain("isActive: boolean;");
    expect(content).toContain("tags: string[];");
    // A field derived from an optional source field renders as an optional key,
    // matching the machine user's own ability to omit it.
    expect(content).toContain("nickname?: string;");
    expect(content).not.toContain("nickname: string;");
  });

  test("extracts machine user names from an external auth reference", () => {
    const coreAuth = defineAuth("core-auth", {
      machineUserAttributes: {},
      machineUsers: { portal: {}, batch: {} },
    });
    const config = { name: "portal-app", auth: coreAuth.asExternal() };

    const { machineUserNames } = extractAttributesFromConfig(config);

    expect(machineUserNames).toEqual(["portal", "batch"]);
  });

  test("extracts machine user names into MachineUserNameRegistry", () => {
    const config = {
      name: "test-app",
      auth: defineAuth("auth", {
        machineUserAttributes: {
          role: t.enum(["ADMIN", "WORKER"]),
        },
        machineUsers: {
          admin: { attributes: { role: "ADMIN" } },
          worker: { attributes: { role: "WORKER" } },
        },
      }),
    };

    const { attributes, machineUserNames } = extractAttributesFromConfig(config);
    expect(machineUserNames).toEqual(["admin", "worker"]);

    const content = generateTypeDefinition({ attributes, machineUserNames });
    expect(content).toContain("interface MachineUserNameRegistry");
    expect(content).toContain("admin: true;");
    expect(content).toContain("worker: true;");
  });

  test("extracts idp names into IdpNameRegistry", () => {
    const config = {
      name: "test-app",
      idp: [{ name: "primary-idp" } as never, { name: "backoffice" } as never],
    };

    const { idpNames } = extractAttributesFromConfig(config);
    expect(idpNames).toEqual(["primary-idp", "backoffice"]);

    const content = generateTypeDefinition({ idpNames });
    expect(content).toContain("interface IdpNameRegistry");
    expect(content).toContain('"primary-idp": true;');
    expect(content).toContain("backoffice: true;");
  });

  test("reads the idp name from a single idp config", () => {
    const config = { name: "test-app", idp: { name: "primary-idp" } as never };

    const { idpNames } = extractAttributesFromConfig(config);
    expect(idpNames).toEqual(["primary-idp"]);
  });

  test("de-duplicates idp names so the registry has unique keys", () => {
    const config = {
      name: "test-app",
      idp: [
        { name: "primary-idp" } as never,
        { name: "backoffice" } as never,
        { name: "primary-idp" } as never,
      ],
    };

    const { idpNames } = extractAttributesFromConfig(config);
    expect(idpNames).toEqual(["primary-idp", "backoffice"]);
  });

  test("extracts connection names into ConnectionNameRegistry", () => {
    const config = {
      name: "test-app",
      auth: defineAuth("auth", {
        machineUserAttributes: {},
        machineUsers: {},
        connections: {
          "google-oauth": {
            type: "oauth2",
            providerUrl: "https://accounts.google.com",
            issuerUrl: "https://accounts.google.com",
            clientId: "x",
            clientSecret: "y",
          },
          "ms365-oauth": {
            type: "oauth2",
            providerUrl: "https://login.microsoftonline.com",
            issuerUrl: "https://login.microsoftonline.com",
            clientId: "x",
            clientSecret: "y",
          },
        },
      }),
    };

    const { connectionNames } = extractAttributesFromConfig(config);
    expect(connectionNames).toEqual(["google-oauth", "ms365-oauth"]);

    const content = generateTypeDefinition({ connectionNames });
    expect(content).toContain("interface ConnectionNameRegistry");
    expect(content).toContain('"google-oauth": true;');
    expect(content).toContain('"ms365-oauth": true;');
  });

  test("extracts AI Gateway names into AIGatewayNameRegistry", () => {
    const config = {
      name: "test-app",
      aiGateways: [{ name: "my-aigateway" } as never, { name: "second-gateway" } as never],
    };

    const { aiGatewayNames } = extractAttributesFromConfig(config);
    expect(aiGatewayNames).toEqual(["my-aigateway", "second-gateway"]);

    const content = generateTypeDefinition({ aiGatewayNames });
    expect(content).toContain("interface AIGatewayNameRegistry");
    expect(content).toContain('"my-aigateway": true;');
    expect(content).toContain('"second-gateway": true;');
  });

  test("de-duplicates AI Gateway names so the registry has unique keys", () => {
    const config = {
      name: "test-app",
      aiGateways: [
        { name: "my-aigateway" } as never,
        { name: "second-gateway" } as never,
        { name: "my-aigateway" } as never,
      ],
    };

    const { aiGatewayNames } = extractAttributesFromConfig(config);
    expect(aiGatewayNames).toEqual(["my-aigateway", "second-gateway"]);
  });

  test("extracts the local auth service's name into AuthNamespaceNameRegistry", () => {
    const config = {
      name: "test-app",
      auth: { name: "my-auth", machineUsers: {} } as never,
    };

    const { authNamespaceNames } = extractAttributesFromConfig(config);
    expect(authNamespaceNames).toEqual(["my-auth"]);

    const content = generateTypeDefinition({ authNamespaceNames });
    expect(content).toContain("interface AuthNamespaceNameRegistry");
    expect(content).toContain('"my-auth": true;');
  });

  test("omits AuthNamespaceNameRegistry entries when no auth is configured", () => {
    const config = { name: "test-app" };

    const { authNamespaceNames } = extractAttributesFromConfig(config);
    expect(authNamespaceNames).toBeUndefined();

    const content = generateTypeDefinition({});
    expect(content).toContain("interface AuthNamespaceNameRegistry {}");
  });

  test("extracts Secret Manager vault names mapped to their secret names into SecretVaultNameRegistry", () => {
    const config = {
      name: "test-app",
      secrets: {
        vaults: {
          "api-keys": { "stripe-secret-key": "sk_test_123", "sendgrid-api-key": "SG.abc" },
          database: { "analytics-connection-string": "postgres://..." },
        },
        options: { ignoreNullishValues: false },
      } as never,
    };

    const { secretVaultNames } = extractAttributesFromConfig(config);
    expect(secretVaultNames).toEqual({
      "api-keys": ["stripe-secret-key", "sendgrid-api-key"],
      database: ["analytics-connection-string"],
    });

    const content = generateTypeDefinition({ secretVaultNames });
    expect(content).toContain("interface SecretVaultNameRegistry");
    expect(content).toContain('"api-keys": "stripe-secret-key" | "sendgrid-api-key";');
    expect(content).toContain('database: "analytics-connection-string";');
  });

  test("never leaks a vault's secret values, only its secret names", () => {
    const config = {
      name: "test-app",
      secrets: {
        vaults: {
          "api-keys": { "stripe-secret-key": "LEAK_ME_IF_YOU_SEE_THIS" },
        },
        options: { ignoreNullishValues: false },
      } as never,
    };

    const { secretVaultNames } = extractAttributesFromConfig(config);
    expect(JSON.stringify(secretVaultNames)).not.toContain("LEAK_ME_IF_YOU_SEE_THIS");
    expect(secretVaultNames).toEqual({ "api-keys": ["stripe-secret-key"] });

    const content = generateTypeDefinition({ secretVaultNames });
    expect(content).not.toContain("LEAK_ME_IF_YOU_SEE_THIS");
  });

  test("omits SecretVaultNameRegistry entries when no secrets are configured", () => {
    const config = { name: "test-app" };

    const { secretVaultNames } = extractAttributesFromConfig(config);
    expect(secretVaultNames).toBeUndefined();

    const content = generateTypeDefinition({});
    expect(content).toContain("interface SecretVaultNameRegistry {}");
  });
});

describe("generateTypeDefinition DateRepresentationRegistry", () => {
  test("keys the app's setting by value and name", () => {
    const result = generateTypeDefinition({
      representations: {
        appName: "example",
        defaultDateRepresentation: "temporal",
        defaultDecimalRepresentation: undefined,
      },
    });
    expect(result).toContain("interface DateRepresentationRegistry {");
    expect(result).toContain('    example: "temporal";');
  });

  test("keys the app's decimal setting in its own registry, and records an unset app as unset", () => {
    const set = generateTypeDefinition({
      representations: {
        appName: "example",
        defaultDateRepresentation: undefined,
        defaultDecimalRepresentation: "decimal",
      },
    });
    expect(set).toContain("interface DecimalRepresentationRegistry {");
    expect(set).toContain('    example: "decimal";');

    const unset = generateTypeDefinition({
      representations: {
        appName: "example",
        defaultDateRepresentation: undefined,
        defaultDecimalRepresentation: undefined,
      },
    });
    expect(unset).toContain('interface DecimalRepresentationRegistry {\n    example: "unset";');
  });

  test("records an unset app under the unset key so it follows the SDK default", () => {
    const result = generateTypeDefinition({
      representations: {
        appName: "example",
        defaultDateRepresentation: undefined,
        defaultDecimalRepresentation: undefined,
      },
    });
    expect(result).toContain('    example: "unset";');
  });

  test("keeps the app name verbatim inside the key", () => {
    const result = generateTypeDefinition({
      representations: {
        appName: "my-app",
        defaultDateRepresentation: "temporal",
        defaultDecimalRepresentation: undefined,
      },
    });
    expect(result).toContain('    "my-app": "temporal";');
  });

  test("emits an empty registry when the app is unknown", () => {
    expect(generateTypeDefinition({})).toContain("interface DateRepresentationRegistry {}");
  });
});

describe("generateTypeDefinitionFromConfig", () => {
  test("declares the registries of the config without writing a file", () => {
    const config = {
      name: "test-app",
      env: { stage: "dev" },
      auth: defineAuth("auth", {
        machineUserAttributes: { role: t.enum(["ADMIN", "WORKER"]) },
        machineUsers: { admin: { attributes: { role: "ADMIN" } } },
      }),
    };

    const content = generateTypeDefinitionFromConfig(config);

    expect(content).toContain('role: "ADMIN" | "WORKER";');
    expect(content).toContain("admin: true;");
    expect(content).toContain("stage: string;");
    expect(content).toContain('"test-app": "unset";');
    expect(content).toContain('declare module "@tailor-platform/sdk"');
  });
});

describe("generateUserTypes", () => {
  const MAPPER_TSCONFIG = JSON.stringify({
    contentMappers: [{ package: "@tailor-platform/sdk", extensions: [".tailor"] }],
  });

  function project(tsconfig: string | undefined) {
    const t = tempDir("generate-user-types-");
    const configPath = path.join(t.dir, "tailor.config.ts");
    fs.writeFileSync(configPath, "");
    if (tsconfig !== undefined) fs.writeFileSync(path.join(t.dir, "tsconfig.json"), tsconfig);
    return { t, configPath, dts: path.join(t.dir, "tailor.d.ts") };
  }

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  test("writes tailor.d.ts when the content mapper is not enabled, prints nothing, and reports missing attributes only in verbose output", async () => {
    const { t, configPath, dts } = project("{}");
    using _t = t;
    const debug = vi.spyOn(logger, "debug").mockImplementation(() => {});
    using stdout = captureStdoutStream();
    using stderr = captureStderr();

    await expect(generateUserTypes({ config: { name: "app" }, configPath })).resolves.toEqual({
      written: true,
      path: dts,
    });

    expect(fs.readFileSync(dts, "utf8")).toContain('declare module "@tailor-platform/sdk"');
    expect(debug).toHaveBeenCalledWith("No attributes found in configuration");
    expect(stdout.output).toBe("");
    expect(stderr.output).toBe("");
  });

  test("writes tailor.d.ts next to a workspace config with the workspace's registries, printing nothing", async () => {
    const { t, configPath, dts } = project("{}");
    using _t = t;
    using stderr = captureStderr();

    await expect(
      generateWorkspaceUserTypes({
        workspace: loadedWorkspace(
          defineWorkspace({ env: { stage: "dev" }, apps: {} }),
          configPath,
        ),
      }),
    ).resolves.toEqual({ written: true, path: dts });

    expect(fs.readFileSync(dts, "utf8")).toContain("stage: string;");
    expect(stderr.output).toBe("");
  });

  test("does not write or warn about tailor.d.ts when none exists and the tsconfig enables the content mapper", async () => {
    const { t, configPath, dts } = project(MAPPER_TSCONFIG);
    using _t = t;
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});

    await expect(generateUserTypes({ config: { name: "app" }, configPath })).resolves.toEqual({
      written: false,
      reason: "contentMapper",
    });

    expect(fs.existsSync(dts)).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  test("still writes the file TAILOR_DTS_PATH names when the content mapper is enabled", async () => {
    const { t, configPath } = project(MAPPER_TSCONFIG);
    using _t = t;
    const explicit = path.join(t.dir, "types", "custom.d.ts");
    vi.stubEnv("TAILOR_DTS_PATH", explicit);

    await expect(generateUserTypes({ config: { name: "app" }, configPath })).resolves.toEqual({
      written: true,
      path: explicit,
    });

    expect(fs.existsSync(explicit)).toBe(true);
  });

  test("warns that an existing tailor.d.ts is no longer updated when the content mapper is enabled", async () => {
    const { t, configPath, dts } = project(MAPPER_TSCONFIG);
    using _t = t;
    fs.writeFileSync(dts, "// old");
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const log = vi.spyOn(logger, "log").mockImplementation(() => {});

    const { value, warnings } = await collectWarnings(() =>
      generateUserTypes({ config: { name: "app" }, configPath }),
    );

    expect(value).toEqual({ written: false, reason: "contentMapper", stalePath: dts });
    expect(fs.readFileSync(dts, "utf8")).toBe("// old");
    const message = `${path.relative(process.cwd(), dts)} is no longer updated because tsconfig.json enables the content mapper.`;
    const suggestion =
      "Delete it, since it keeps names you removed from the config, and enable the content mapper in every tsconfig project that reads it.";
    expect(warnings).toEqual([
      { type: "typeDefinitionsStale", message, suggestion, context: { configPath, path: dts } },
    ]);
    expect(warn).toHaveBeenCalledWith(message);
    expect(log).toHaveBeenCalledWith(suggestion);
  });

  async function generateIntoDirectory(verbose: boolean) {
    const { t, configPath } = project("{}");
    using _t = t;
    vi.stubEnv("TAILOR_DTS_PATH", t.dir);
    vi.spyOn(logger, "verbose", "get").mockReturnValue(verbose);
    vi.spyOn(logger, "debug").mockImplementation(() => {});
    using stderr = captureStderr();
    const result = await generateUserTypes({ config: { name: "app" }, configPath });
    return { result, stderr: stderr.output };
  }

  test("returns a failed write and its error, with the stack under verbose output, without throwing or printing it", async () => {
    const { result, stderr } = await generateIntoDirectory(true);

    expect(result).toEqual({
      written: false,
      reason: "failed",
      error: expect.objectContaining({
        message: expect.stringContaining("EISDIR"),
        stack: expect.stringContaining("EISDIR"),
      }),
    });
    expect(stderr).toBe("");
  });

  test("leaves the stack out of a returned failure without verbose output", async () => {
    const { result } = await generateIntoDirectory(false);

    expect(result).toEqual({
      written: false,
      reason: "failed",
      error: expect.not.objectContaining({ stack: expect.anything() }),
    });
  });
});

describe("generateTypeDefinitionFromWorkspace", () => {
  test("declares the names of every Auth service once, and their attributes as one map", () => {
    const workspace = loadedWorkspace(
      defineWorkspace({
        env: { stage: "dev" },
        auth: {
          "corp-auth": defineAuth("corp-auth", {
            machineUserAttributes: { role: t.enum(["ADMIN", "WORKER"]), tenant: t.string() },
            machineUsers: {
              admin: { attributes: { role: "ADMIN", tenant: "corp" } },
              seeder: { attributes: { role: "WORKER", tenant: "corp" } },
            },
          }),
          "partner-auth": defineAuth("partner-auth", {
            machineUserAttributes: { role: t.string(), region: t.string() },
            machineUsers: { seeder: { attributes: { role: "partner", region: "eu" } } },
          }),
        },
        apps: {},
      }),
    );

    const content = generateTypeDefinitionFromWorkspace(workspace);

    expect(content).toContain('role: "ADMIN" | "WORKER" | string;');
    expect(content).toContain("tenant?: string;");
    expect(content).toContain("region?: string;");
    expect(content.match(/^ {4}seeder: true;$/gm)).toHaveLength(1);
    expect(content).toContain("admin: true;");
    expect(content).toContain('"corp-auth": true;');
    expect(content).toContain('"partner-auth": true;');
    expect(content).toContain("stage: string;");
    expect(content).toContain('workspace: "unset";');
  });

  test("declares the IdPs, AI Gateways, secrets, and connections the workspace defines", () => {
    const google = {
      type: "oauth2",
      providerUrl: "https://accounts.google.com",
      issuerUrl: "https://accounts.google.com",
      clientId: "x",
      clientSecret: "y",
    } as const;
    const workspace = loadedWorkspace(
      defineWorkspace({
        auth: {
          "corp-auth": defineAuth("corp-auth", {
            machineUserAttributes: {},
            machineUsers: {},
            connections: { google, slack: google },
          }),
          "partner-auth": defineAuth("partner-auth", {
            machineUserAttributes: {},
            machineUsers: {},
            connections: { google },
          }),
        },
        idp: { "corp-idp": defineIdp("corp-idp", { clients: ["default"] }) },
        aiGateways: [defineAIGateway("assistant", { authNamespace: "corp-auth" })],
        secrets: defineSecretManager({ "api-keys": { stripe: "sk_test" } }),
        apps: {},
      }),
    );

    const content = generateTypeDefinitionFromWorkspace(workspace);

    expect(content.match(/^ {4}google: true;$/gm)).toHaveLength(1);
    expect(content).toContain("slack: true;");
    expect(content).toContain('"corp-idp": true;');
    expect(content).toContain("assistant: true;");
    expect(content).toContain('"api-keys": "stripe";');
  });

  test("declares the attributes of a single Auth service as a defineConfig() config does", () => {
    const auth = defineAuth("corp-auth", {
      machineUserAttributes: { role: t.enum(["ADMIN", "WORKER"]) },
      machineUsers: { admin: { attributes: { role: "ADMIN" } } },
    });

    const content = generateTypeDefinitionFromWorkspace(
      loadedWorkspace(defineWorkspace({ auth: { "corp-auth": auth }, apps: {} })),
    );

    expect(content).toContain('role: "ADMIN" | "WORKER";');
  });

  test("declares the tenantId attribute when userProfile.tenantIdField is set", () => {
    const user = db.table("User", {
      email: db.string().unique(),
      tenantId: db.uuid(),
      role: db.enum(["ADMIN", "WORKER"]),
    });
    const auth = defineAuth("corp-auth", {
      userProfile: {
        type: user,
        usernameField: "email",
        tenantIdField: "tenantId",
        attributes: { role: true },
      },
      machineUsers: {},
    });

    const content = generateTypeDefinitionFromWorkspace(
      loadedWorkspace(defineWorkspace({ auth: { "corp-auth": auth }, apps: {} })),
    );

    expect(content).toContain("tenantId?: string;");
    expect(content).toContain('role: "ADMIN" | "WORKER";');
  });

  test("declares no AttributeList for an Auth service that lists attributes", () => {
    const user = db.table("User", {
      email: db.string().unique(),
      tenantIds: db.uuid({ array: true }),
      teamIds: db.uuid({ array: true }),
    });
    const listing = defineAuth("a", {
      userProfile: { type: user, usernameField: "email", attributeList: ["tenantIds", "teamIds"] },
      machineUsers: {},
    });

    const content = generateTypeDefinitionFromWorkspace(
      loadedWorkspace(defineWorkspace({ auth: { a: listing }, apps: {} })),
    );

    expect(content).not.toContain("AttributeList");
  });

  test("records the workspace's defaultDateRepresentation under one key, whatever its apps", () => {
    const content = generateTypeDefinitionFromWorkspace(
      loadedWorkspace(defineWorkspace({ defaultDateRepresentation: "temporal", apps: {} })),
    );

    expect(content).toContain('workspace: "temporal";');
  });
});
