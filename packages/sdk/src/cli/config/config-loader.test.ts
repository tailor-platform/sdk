import * as fs from "node:fs";
import * as os from "node:os";
import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { describe, expect, test } from "vitest";
import { getErrorDiagnostics, withErrorDiagnostics } from "#/cli/errors/error-diagnostics";
import { errorToJson } from "#/cli/errors/error-json";
import { tempCwd } from "#/cli/test-helpers/temp-cwd";
import { brandedDefault } from "#/cli/test-helpers/workspace-config";
import { describeTerminalError } from "#/cli/ui/github-actions";
import { invalidPluginsExports } from "#/plugin/test-helpers/invalid-plugins-exports";
import { PluginValidationError } from "#/utils/plugin-validation-error";
import { atConfigSource, loadConfig, loadConfigFile } from "./config-loader";

// Assembled at runtime: spelled out in full, this fixture is indistinguishable
// from a live credential to the repository's own push protection.
const SLACK_TOKEN = ["xoxb", "123456789012", "1234567890123", "AbCdEfGhIjKlMnOpQrStUvWx"].join("-");

function writeConfig(source: string): string {
  const dir = tempDirForTest("tailor-config-");
  const configPath = path.join(dir, "tailor.config.ts");
  fs.writeFileSync(configPath, source);
  return configPath;
}

async function rejectionOf(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected the config to be rejected");
}

const allowedSlackToken = `{ value: ${JSON.stringify(SLACK_TOKEN)}, allowSecretReason: "demo workspace" }`;

describe("loadConfigFile", () => {
  test("loads a defineWorkspace config as a workspace with every env value resolved", async () => {
    const configPath = writeConfig(
      brandedDefault(
        "workspace-config",
        `{
          env: { APP_ENV: "DEV", SLACK_BOT_TOKEN: ${allowedSlackToken} },
          resolver: { "shop-api": { files: [], env: { SLACK_BOT_TOKEN: ${allowedSlackToken} } } },
          executor: { files: [], env: { SLACK_BOT_TOKEN: ${allowedSlackToken} } },
          workflow: { files: [], env: { SLACK_BOT_TOKEN: ${allowedSlackToken} } },
          auth: { "corp-auth": { name: "corp-auth", env: { SLACK_BOT_TOKEN: ${allowedSlackToken} } } },
          apps: { shop: { resolver: ["shop-api"], auth: "corp-auth" } },
        }`,
      ) + `\nexport const plugins = [{ id: "first", description: "First plugin" }];`,
    );

    const loaded = await loadConfigFile(configPath);

    const resolved = { SLACK_BOT_TOKEN: SLACK_TOKEN };
    expect(loaded).toEqual({
      kind: "workspace",
      workspace: {
        env: { APP_ENV: "DEV", SLACK_BOT_TOKEN: SLACK_TOKEN },
        db: {},
        resolver: { "shop-api": { files: [] } },
        executor: { files: [] },
        workflow: { files: [] },
        auth: { "corp-auth": { name: "corp-auth" } },
        idp: {},
        envOverrides: {
          resolver: { "shop-api": resolved },
          executor: resolved,
          workflow: resolved,
          auth: { "corp-auth": resolved },
        },
        apps: { shop: { db: [], resolver: ["shop-api"], auth: "corp-auth" } },
        definedBy: "defineWorkspace",
        path: configPath,
      },
      plugins: [{ id: "first", description: "First plugin" }],
    });
  });

  test("loads a defineApp config as a workspace with one application", async () => {
    const configPath = writeConfig(
      brandedDefault(
        "app-config",
        `{ name: "shop", env: { APP_ENV: "DEV" }, cors: ["https://shop.example.com"] }`,
      ),
    );

    const loaded = await loadConfigFile(configPath);

    expect(loaded).toMatchObject({
      kind: "workspace",
      workspace: {
        env: { APP_ENV: "DEV" },
        apps: { shop: { db: [], resolver: [], cors: ["https://shop.example.com"] } },
      },
    });
  });

  test.each([
    {
      name: "defineWorkspace",
      source: `export default defineWorkspace({ db: { main: { files: [] } }, apps: { shop: { db: ["main"] } } });`,
    },
    {
      name: "defineApp",
      source: `export default defineApp({ name: "shop", db: { main: { files: [] } } });`,
    },
  ])("loads a config made with $name from @tailor-platform/sdk", async ({ source }) => {
    const configPath = writeConfig(
      `import { defineApp, defineWorkspace } from "@tailor-platform/sdk";\n${source}\n`,
    );

    const loaded = await loadConfigFile(configPath);

    expect(loaded).toMatchObject({
      kind: "workspace",
      workspace: { apps: { shop: { db: ["main"] } } },
    });
  });

  test("reports a value the types would reject as CONFIG_INVALID", async () => {
    const configPath = writeConfig(
      brandedDefault(
        "workspace-config",
        `{ db: { "customer-db": { files: [] } }, apps: { shop: { db: ["typo"] } } }`,
      ),
    );

    const error = await rejectionOf(loadConfigFile(configPath));

    expect(error).toMatchObject({
      code: "CONFIG_INVALID",
      context: {
        file: configPath,
        exportName: "default",
        issues: [
          {
            path: ["apps", "shop", "db", 0],
            message: `'apps.shop.db' lists "typo", which is not a key of 'db'.`,
          },
        ],
      },
    });
  });

  test.each([
    {
      name: "defineWorkspace",
      kind: "workspace-config" as const,
      source: `{
        env: { SLACK_BOT_TOKEN: "placeholder" },
        resolver: { "shop-api": { files: [], env: { SLACK_BOT_TOKEN: ${JSON.stringify(SLACK_TOKEN)} } } },
        executor: { files: [], env: { SLACK_BOT_TOKEN: ${JSON.stringify(SLACK_TOKEN)} } },
        workflow: { files: [], env: { SLACK_BOT_TOKEN: ${JSON.stringify(SLACK_TOKEN)} } },
        auth: { "corp-auth": { name: "corp-auth", env: { SLACK_BOT_TOKEN: ${JSON.stringify(SLACK_TOKEN)} } } },
        apps: {},
      }`,
      paths: [
        ["resolver", "shop-api", "env", "SLACK_BOT_TOKEN"],
        ["executor", "env", "SLACK_BOT_TOKEN"],
        ["workflow", "env", "SLACK_BOT_TOKEN"],
        ["auth", "corp-auth", "env", "SLACK_BOT_TOKEN"],
      ],
    },
    {
      name: "defineApp",
      kind: "app-config" as const,
      source: `{
        name: "shop",
        env: { SLACK_BOT_TOKEN: "placeholder" },
        auth: { name: "corp-auth", env: { SLACK_BOT_TOKEN: ${JSON.stringify(SLACK_TOKEN)} } },
      }`,
      paths: [["auth", "env", "SLACK_BOT_TOKEN"]],
    },
  ])(
    "rejects credentials in the env overrides of a $name config at the paths written",
    async ({ kind, source, paths }) => {
      const configPath = writeConfig(brandedDefault(kind, source));

      const error = await rejectionOf(loadConfigFile(configPath));

      expect(error).toMatchObject({
        code: "CONFIG_INVALID",
        context: {
          file: configPath,
          issues: paths.map((issuePath) => expect.objectContaining({ path: issuePath })),
        },
      });
    },
  );
});

describe("loadConfig", () => {
  test.each([
    { kind: "workspace-config" as const, source: `{ apps: {} }` },
    { kind: "app-config" as const, source: `{ name: "shop" }` },
  ])("rejects a $kind config, which commands do not support yet", async ({ kind, source }) => {
    const configPath = writeConfig(brandedDefault(kind, source));

    const error = await rejectionOf(loadConfig(configPath));

    expect(error).toMatchObject({ code: "CONFIG_KIND_UNSUPPORTED" });
    expect(error).not.toMatchObject({ suggestion: expect.stringContaining("defineConfig()") });
    expect(getErrorDiagnostics(error).location).toEqual({ file: configPath });
  });

  test("reports a directory tree without a config as CONFIG_NOT_FOUND", async () => {
    using _cwd = tempCwd("tailor-config-none-");

    await expect(loadConfig()).rejects.toMatchObject({
      code: "CONFIG_NOT_FOUND",
      suggestion:
        "Run from the app directory, or pass the config file with `configPath` / `--config`.",
    });
  });

  test("reports a config path that does not exist as CONFIG_NOT_FOUND", async () => {
    const configPath = path.join(os.tmpdir(), "tailor-config-missing", "tailor.config.ts");

    const error = await rejectionOf(loadConfig(configPath));

    expect(error).toMatchObject({
      code: "CONFIG_NOT_FOUND",
      message: `Configuration file not found: ${configPath}`,
      suggestion: "Check the path given with `configPath` / `--config` or TAILOR_CONFIG_PATH.",
      context: { file: configPath },
    });
    expect(getErrorDiagnostics(error).location).toBeUndefined();
  });

  test("preserves class plugin state when invoking generation hooks", async () => {
    const configPath = writeConfig(`
      export default { name: "test-app" };
      class StatefulPlugin {
        id = "stateful";
        description = "Plugin with private state";
        #content = "preserved";
        onTailorDBReady() {
          return { files: [{ path: "output.txt", content: this.#content }] };
        }
      }
      export const plugins = [new StatefulPlugin()];
    `);

    const { plugins } = await loadConfig(configPath);

    expect(
      await plugins[0]!.onTailorDBReady!({
        tailordb: [],
        auths: {},
        baseDir: path.dirname(configPath),
        configPath,
        pluginConfig: undefined,
      }),
    ).toEqual({ files: [{ path: "output.txt", content: "preserved" }] });
  });

  test("collects plugins from the `plugins` export", async () => {
    const configPath = writeConfig(`
      export default { name: "test-app", db: { marker: "preserved" } };
      export const plugins = [{ id: "first", description: "First plugin", custom: "kept" }];
    `);

    const { config, plugins } = await loadConfig(configPath);

    expect(config.db).toEqual({ marker: "preserved" });
    expect(plugins).toEqual([{ id: "first", description: "First plugin", custom: "kept" }]);
  });

  test("ignores array exports under any name other than `plugins`", async () => {
    const configPath = writeConfig(`
      export default { name: "test-app" };
      export const generators = [{ id: "legacy", description: "Legacy export name" }];
      export const plugins2 = [{ id: "second", description: "Second plugin" }];
    `);

    const { plugins } = await loadConfig(configPath);

    expect(plugins).toEqual([]);
  });

  test.each(invalidPluginsExports)(
    "reports a `plugins` export that $name as CONFIG_INVALID, pointing at the config file",
    async ({ pluginsExport, issues, suggestion, message }) => {
      const configPath = writeConfig(`
        export default { name: "test-app" };
        export const plugins = ${pluginsExport};
      `);

      const error = await rejectionOf(loadConfig(configPath));

      expect(error).toMatchObject({
        code: "CONFIG_INVALID",
        context: { file: configPath, exportName: "plugins", issues },
      });
      expect(error).toHaveProperty("suggestion", suggestion);
      expect(error.message).toContain(message);
      expect(error.message).toMatch(/^Invalid `plugins` export:\n/);
      expect(error.message).not.toContain("tailor.config");
      expect(getErrorDiagnostics(error).location).toEqual({ file: configPath });
    },
  );

  test("reports every rejected `plugins` item together", async () => {
    const configPath = writeConfig(`
      export default { name: "test-app" };
      export const plugins = [
        { id: "dup", description: "First" },
        null,
        { id: "dup", description: "Second" },
      ];
    `);

    const error = await rejectionOf(loadConfig(configPath));

    expect(error).toMatchObject({
      code: "CONFIG_INVALID",
      context: {
        issues: [
          { path: [1], message: "Invalid input: expected object, received null" },
          { path: [2, "id"], message: 'Duplicate plugin ID "dup"' },
        ],
      },
    });
  });

  test("reports an invalid default export as CONFIG_INVALID", async () => {
    const configPath = writeConfig(`export default { name: "myApp" };`);
    const applicationName =
      "must be 3-30 lowercase letters, digits, or hyphens, starting and ending with a letter or digit";

    const error = await rejectionOf(loadConfig(configPath));

    expect(error).toMatchObject({
      code: "CONFIG_INVALID",
      message: `Invalid Tailor config:\n  - name: ${applicationName}`,
      context: {
        file: configPath,
        exportName: "default",
        issues: [{ path: ["name"], message: applicationName }],
      },
    });
  });

  test("keeps a field's own message for a value outside its allowed set", async () => {
    const configPath = writeConfig(`export default { name: "test-app", maintenanceMode: "yes" };`);

    const error = await rejectionOf(loadConfig(configPath));

    expect(error).toMatchObject({
      context: {
        issues: [
          {
            path: ["maintenanceMode"],
            message: `'maintenanceMode' must be false, "migration", or "deploy".`,
          },
        ],
      },
    });
  });

  test("reports an invalid `plugins` item as CONFIG_INVALID, naming its index", async () => {
    const configPath = writeConfig(`
      export default { name: "test-app" };
      export const plugins = [{ id: "valid", description: "Valid item" }, null];
    `);

    const error = await rejectionOf(loadConfig(configPath));

    expect(error).toMatchObject({
      code: "CONFIG_INVALID",
      message: `Invalid \`plugins\` export:\n  - 1: Invalid input: expected object, received null`,
      context: {
        file: configPath,
        exportName: "plugins",
        issues: [{ path: [1], message: "Invalid input: expected object, received null" }],
      },
    });
  });

  test("reports a module without a default export as CONFIG_INVALID, pointing at the config file", async () => {
    const configPath = writeConfig(`export const name = "test-app";`);

    const error = await rejectionOf(loadConfig(configPath));

    expect(error).toMatchObject({
      code: "CONFIG_INVALID",
      message: "Invalid Tailor config:\n  - (root): default export not found",
      suggestion:
        "Export the config as the default export: export default defineConfig({ ... }), or defineWorkspace() or defineApp() in place of defineConfig()",
      context: {
        file: configPath,
        exportName: "default",
        issues: [{ path: [], message: "default export not found" }],
      },
    });
    expect(getErrorDiagnostics(error).location).toEqual({ file: configPath });
  });

  test("rejects a credential in env, pointing at the config it came from", async () => {
    const configPath = writeConfig(
      `export default { name: "test-app", env: { SLACK_BOT_TOKEN: ${JSON.stringify(SLACK_TOKEN)} } };`,
    );

    const error = await rejectionOf(loadConfig(configPath));

    expect(error).toMatchObject({ code: "CONFIG_INVALID", context: { file: configPath } });
    expect(error.message).not.toContain(configPath);
    expect(getErrorDiagnostics(error).location).toEqual({ file: configPath });
  });

  test("resolves an allowed entry to its value, so the reason never travels with it", async () => {
    const configPath = writeConfig(
      `export default {
        name: "test-app",
        env: {
          SLACK_BOT_TOKEN: { value: ${JSON.stringify(SLACK_TOKEN)}, allowSecretReason: "demo workspace" },
          RETRIES: 3,
        },
      };`,
    );

    const { config } = await loadConfig(configPath);

    expect(config.env).toEqual({ SLACK_BOT_TOKEN: SLACK_TOKEN, RETRIES: 3 });
  });

  test("requires an allowed entry to state a reason", async () => {
    const configPath = writeConfig(
      `export default {
        name: "test-app",
        env: { SLACK_BOT_TOKEN: { value: ${JSON.stringify(SLACK_TOKEN)}, allowSecretReason: "" } },
      };`,
    );

    await expect(loadConfig(configPath)).rejects.toThrow(
      /'allowSecretReason' must state why the value is safe to keep in 'env'/,
    );
  });

  test("rejects an allowance on a boolean, which is never detected", async () => {
    const configPath = writeConfig(
      `export default {
        name: "test-app",
        env: { FEATURE: { value: true, allowSecretReason: "not a credential" } },
      };`,
    );

    await expect(loadConfig(configPath)).rejects.toThrow(/env\.FEATURE/);
  });

  test("leaves a config without env alone", async () => {
    const configPath = writeConfig(`export default { name: "test-app" };`);

    const { config } = await loadConfig(configPath);

    expect(config.env).toBeUndefined();
    expect(config.name).toBe("test-app");
  });
});

// The CLI strips types with amaro, which reports source it cannot parse as a
// plain object rather than an Error. Vitest transforms these files with Vite
// instead, so the diagnostic is reproduced from its observed shape.
const syntaxDiagnostic = {
  code: "InvalidSyntax",
  message: "Unexpected token `=`. Expected an identifier",
  snippet: "const broken: = ;",
  filename: "/repo/tailordb/User.ts",
  startLine: 4,
  startColumn: 14,
  endLine: 4,
  endColumn: 15,
};

const otherPluginValidationErrorBrand = Symbol.for("tailor-platform/sdk:plugin-validation-error");

class OtherPluginValidationError extends Error {
  readonly [otherPluginValidationErrorBrand] = true;
  readonly code: string;
  readonly suggestion?: string | undefined;
  readonly context?: PluginValidationError["context"];

  constructor(options: ConstructorParameters<typeof PluginValidationError>[0]) {
    super(options.message);
    this.code = options.code;
    this.suggestion = options.suggestion;
    this.context = options.context;
  }
}

describe("atConfigSource", () => {
  describe.each([PluginValidationError, OtherPluginValidationError])("with %s", (ErrorClass) => {
    test.each([undefined, { file: "/repo/plugin-options.ts", line: 9 }])(
      "preserves plugin validation diagnostics with source location %j",
      (location) => {
        const context = { pluginId: "example", duplicates: [{ name: "web", indices: [0, 2] }] };
        const original = new ErrorClass({
          code: "EXAMPLE_INVALID",
          message: "Invalid example options",
          suggestion: "Fix the example options.",
          context,
        });
        if (location) withErrorDiagnostics(original, { location });

        const result = atConfigSource(original, "/repo/tailor.config.ts");
        const expectedLocation = location ?? { file: "/repo/tailor.config.ts" };
        const source = path.relative(process.cwd(), expectedLocation.file);
        const line = location ? ":9" : "";

        expect(result).toMatchObject({ name: "CLIError", cause: original });
        expect(getErrorDiagnostics(result as Error).location).toEqual(expectedLocation);
        expect(errorToJson(result)).toEqual({
          error: {
            code: "EXAMPLE_INVALID",
            message: `${source}${line}: Invalid example options`,
            suggestion: "Fix the example options.",
            context,
          },
        });
      },
    );
  });

  test("reports a plugin validation error with an empty code as CLI_ERROR", () => {
    const result = atConfigSource(
      new PluginValidationError({ code: "", message: "Invalid example options" }),
      "/repo/tailor.config.ts",
    );

    expect(errorToJson(result).error.code).toBe("CLI_ERROR");
    expect(describeTerminalError(result).title).toBe("CLI_ERROR");
  });

  test("reports unparsable source as SYNTAX_INVALID at the line it failed on", () => {
    const result = atConfigSource(syntaxDiagnostic, "/repo/tailor.config.ts");

    expect(result).toMatchObject({
      name: "CLIError",
      code: "SYNTAX_INVALID",
      message: `Invalid syntax: Unexpected token \`=\`. Expected an identifier`,
      context: { file: "/repo/tailordb/User.ts", line: 4 },
      cause: syntaxDiagnostic,
    });
    expect(getErrorDiagnostics(result as Error).location).toEqual({
      file: "/repo/tailordb/User.ts",
      line: 4,
    });
  });

  test("names the file unparsable source was found in, not the config importing it", () => {
    const result = atConfigSource(syntaxDiagnostic, "/repo/tailor.config.ts");

    expect(getErrorDiagnostics(result as Error).location?.file).toBe("/repo/tailordb/User.ts");
  });

  test("attributes a failure that names no source to the config file", () => {
    const result = atConfigSource(new Error("boom"), "/repo/tailor.config.ts");

    expect(getErrorDiagnostics(result as Error).location).toEqual({
      file: "/repo/tailor.config.ts",
    });
  });

  test("keeps a location the failure already carries", () => {
    const located = withErrorDiagnostics(new Error("boom"), {
      location: { file: "/repo/resolvers/order.ts", line: 9 },
    });

    const result = atConfigSource(located, "/repo/tailor.config.ts");

    expect(getErrorDiagnostics(result as Error).location).toEqual({
      file: "/repo/resolvers/order.ts",
      line: 9,
    });
  });

  test("leaves a thrown value that is not an Error alone", () => {
    const thrown = { unrecognized: true };

    expect(atConfigSource(thrown, "/repo/tailor.config.ts")).toBe(thrown);
  });

  test("omits the line when the diagnostic carries none", () => {
    const { startLine: _startLine, ...withoutLine } = syntaxDiagnostic;

    const result = atConfigSource(withoutLine, "/repo/tailor.config.ts");

    expect(result).toMatchObject({
      message: `Invalid syntax: Unexpected token \`=\`. Expected an identifier`,
    });
    expect((result as { context?: unknown }).context).toEqual({ file: "/repo/tailordb/User.ts" });
    expect(getErrorDiagnostics(result as Error).location).toEqual({
      file: "/repo/tailordb/User.ts",
    });
  });
});
