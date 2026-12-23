import * as fs from "node:fs";
import { runCommand } from "@politty/zod";
import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { captureStderr, captureStdoutStream } from "#/cli/test-helpers/capture-output";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { silenceLogger } from "#/cli/test-helpers/silence-logger";
import {
  brandedDefault,
  WORKSPACE_DB_SOURCE,
  writeWorkspaceTables,
} from "#/cli/test-helpers/workspace-config";
import { logger } from "#/cli/ui/logger";
import { generate } from "./service";
import { generateCommand } from "./index";
import type { GenerateProgressEvent } from "./options";

const TABLE = (name: string) =>
  `import { db, unsafeAllowAllGqlPermission, unsafeAllowAllTypePermission } from "@tailor-platform/sdk";
export const table = db
  .table(${JSON.stringify(name)}, { email: db.string().unique() })
  .permission(unsafeAllowAllTypePermission)
  .gqlPermission(unsafeAllowAllGqlPermission);
`;

// Records what the TailorDB-ready hook receives, and what reading `auth` gives or throws.
const RECORDING_PLUGIN = `{
  id: "record",
  description: "Records the TailorDB-ready context",
  onTailorDBReady: (ctx) => {
    let auth;
    try {
      auth = ctx.auth?.name ?? null;
    } catch (error) {
      auth = { code: error.code, suggestion: error.suggestion };
    }
    const record = {
      namespaces: ctx.tailordb.map((namespace) => namespace.namespace),
      configPath: ctx.configPath,
      auths: Object.keys(ctx.auths),
      auth,
    };
    return { files: [{ path: "./generated/ready.json", content: JSON.stringify(record) }] };
  },
}`;

const AUTH = (name: string) =>
  `${JSON.stringify(name)}: defineAuth(${JSON.stringify(name)}, { machineUserAttributes: {}, machineUsers: {} })`;

function workspaceConfig(
  auths: string[],
  apps = '{ shop: { db: ["customer-db", "order-db"] } }',
): string {
  return `import { defineAuth, definePlugins } from "@tailor-platform/sdk";
import { kyselyTypePlugin } from "@tailor-platform/sdk/plugin/kysely-type";
${brandedDefault(
  "workspace-config",
  `{
  db: ${WORKSPACE_DB_SOURCE},
  auth: { ${auths.map(AUTH).join(", ")} },
  apps: ${apps},
}`,
)}
export const plugins = definePlugins(
  kyselyTypePlugin({ distPath: "./generated/db.ts" }),
  ${RECORDING_PLUGIN},
);
`;
}

describe("generate with a workspace config", () => {
  let dir: string;
  let configPath: string;
  const originalCwd = process.cwd();

  beforeEach(() => {
    // Inside the package, so the project's `@tailor-platform/sdk` imports resolve to its build.
    dir = tempDirForTest(".workspace-generate-", { parent: import.meta.dirname });
    configPath = path.join(dir, "tailor.config.ts");
    writeWorkspaceTables(dir, TABLE);
    process.chdir(dir);
    vi.stubEnv("TAILOR_BUILD_OUTPUT_DIR", path.join(dir, ".tailor"));
    silenceLogger("log", "info", "success", "warn", "newline", "debug");
  });

  afterEach(() => {
    process.chdir(originalCwd);
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function readJson(file: string): unknown {
    return JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
  }

  test("writes the Kysely types of every namespace, including one no application lists", async () => {
    fs.writeFileSync(configPath, workspaceConfig(["corp-auth"]));

    await generate({ configPath });

    const types = fs.readFileSync(path.join(dir, "generated", "db.ts"), "utf8");
    expect(types).toContain('"customer-db": {');
    expect(types).toContain('"order-db": {');
    expect(types).toContain('"ledger-db": {');
    expect(readJson("generated/ready.json")).toMatchObject({
      namespaces: ["customer-db", "order-db", "ledger-db"],
      configPath,
    });
    expect(fs.readFileSync(path.join(dir, "tailor.d.ts"), "utf8")).toContain('workspace: "unset";');
  });

  test("prints nothing, and reports the type definitions, the target, and each plugin's files through onProgress", async () => {
    fs.writeFileSync(configPath, workspaceConfig(["corp-auth"]));
    vi.restoreAllMocks();
    const events: GenerateProgressEvent[] = [];
    using stdout = captureStdoutStream();
    using stderr = captureStderr();

    const result = await generate({ configPath, onProgress: (event) => events.push(event) });

    expect(stdout.output).toBe("");
    expect(stderr.output).toBe("");
    expect(events.slice(0, 2)).toEqual([
      { type: "typeDefinitionsGenerated", typeDefinitions: result.typeDefinitions },
      { type: "generationStarted", configPath },
    ]);
    expect(events.slice(2)).toEqual(
      expect.arrayContaining(
        ["@tailor-platform/kysely-type", "record"].map((plugin) => ({
          type: "pluginFilesWritten",
          plugin,
          files: result.files.filter((file) => file.plugin === plugin),
        })),
      ),
    );
    expect(events).toHaveLength(4);
  });

  test("writes every plugin's files when onProgress throws, and warns about it", async () => {
    fs.writeFileSync(configPath, workspaceConfig(["corp-auth"]));
    vi.restoreAllMocks();
    using stderr = captureStderr();

    await generate({
      configPath,
      onProgress: () => {
        throw new Error("listener failed");
      },
    });

    expect(fs.existsSync(path.join(dir, "generated", "ready.json"))).toBe(true);
    expect(stderr.output).toContain("A progress listener failed: listener failed");
  });

  test("tailor generate prints the type definitions, the target, and each plugin's files", async () => {
    fs.writeFileSync(configPath, workspaceConfig(["corp-auth"]));
    vi.restoreAllMocks();
    using _json = jsonMode(false);
    using stderr = captureStderr();

    const result = await runCommand(generateCommand, ["--config", configPath]);

    expect(result.success).toBe(true);
    const lines = stderr.output.split("\n");
    expect(lines.slice(0, 5)).toEqual([
      "",
      "Generated type definitions: tailor.d.ts",
      "",
      "Generation for workspace: tailor.config.ts",
      expect.stringMatching(/^(@tailor-platform\/kysely-type|record) \| generation complete$/),
    ]);
    expect(lines.slice(4, 6).toSorted()).toEqual([
      "@tailor-platform/kysely-type | generation complete",
      "record | generation complete",
    ]);
    expect(lines.slice(6)).toEqual([""]);
  });

  test("returns the warnings it reported in the result and the JSON output", async () => {
    fs.writeFileSync(
      path.join(dir, "db", "ledger", "table.ts"),
      `import { db, unsafeAllowAllTypePermission } from "@tailor-platform/sdk";
export const table = db
  .table("Entry", { email: db.string() })
  .permission(unsafeAllowAllTypePermission)
  .gqlPermission([{ conditions: [[{ user: "role" }, "=", "ADMIN"]], actions: "all" }]);
`,
    );
    fs.writeFileSync(configPath, workspaceConfig(["corp-auth"]));
    const warning = {
      type: "tailordbPermitOmitted",
      message:
        'TailorDB table "Entry" has permission rule(s) gql[0] in object form without an explicit "permit"; they default to "deny". Set permit: true (allow) or permit: false (deny) to silence this warning.',
      context: { namespace: "ledger-db", table: "Entry", rules: ["gql[0]"] },
    };
    using _json = jsonMode();
    using out = vi.spyOn(logger, "out").mockImplementation(() => {});

    const result = await generate({ configPath });
    await runCommand(generateCommand, ["--config", configPath]);

    expect(result.warnings).toEqual([warning]);
    expect(out).toHaveBeenCalledWith(expect.objectContaining({ warnings: [warning] }));
  });

  test("accepts a table name that namespaces of different applications share", async () => {
    fs.writeFileSync(path.join(dir, "db", "ledger", "table.ts"), TABLE("Customer"));
    fs.writeFileSync(
      configPath,
      workspaceConfig(
        ["corp-auth"],
        '{ shop: { db: ["customer-db", "order-db"] }, books: { db: ["ledger-db"] } }',
      ),
    );

    await generate({ configPath });

    const types = fs.readFileSync(path.join(dir, "generated", "db.ts"), "utf8");
    expect(types.match(/Customer: \{/g)).toHaveLength(2);
  });

  test("accepts a table name that a namespace no application lists shares", async () => {
    fs.writeFileSync(path.join(dir, "db", "ledger", "table.ts"), TABLE("Customer"));
    fs.writeFileSync(configPath, workspaceConfig(["corp-auth"]));

    await expect(generate({ configPath })).resolves.toMatchObject({
      typeDefinitions: { written: true, path: path.join(dir, "tailor.d.ts") },
      files: [
        {
          plugin: "@tailor-platform/kysely-type",
          path: path.join(dir, "generated", "db.ts"),
          written: true,
        },
        { plugin: "record", path: path.join(dir, "generated", "ready.json"), written: true },
      ],
    });
  });

  test("asks for table names unique across the namespaces of one application", async () => {
    fs.writeFileSync(path.join(dir, "db", "order", "table.ts"), TABLE("Customer"));
    fs.writeFileSync(
      configPath,
      workspaceConfig(
        ["corp-auth"],
        '{ shop: { db: ["customer-db"] }, books: { db: ["order-db", "customer-db"] } }',
      ),
    );

    await expect(generate({ configPath })).rejects.toMatchObject({
      code: "DEFINITION_NAME_DUPLICATE",
      suggestion:
        'Give each TailorDB type a name that is unique across all TailorDB namespaces of application "books".',
    });
  });

  test("passes plugins the only Auth service as auth, and every Auth service as auths", async () => {
    fs.writeFileSync(configPath, workspaceConfig(["corp-auth"]));

    await generate({ configPath });

    expect(readJson("generated/ready.json")).toMatchObject({
      auths: ["corp-auth"],
      auth: "corp-auth",
    });
  });

  test("points plugins that read auth to auths when the workspace has several Auth services", async () => {
    fs.writeFileSync(configPath, workspaceConfig(["corp-auth", "partner-auth"]));

    await generate({ configPath });

    expect(readJson("generated/ready.json")).toMatchObject({
      auths: ["corp-auth", "partner-auth"],
      auth: {
        code: "PLUGIN_CONTEXT_FIELD_AMBIGUOUS",
        suggestion: 'Change the code that reads "auth" to read "auths".',
      },
    });
  });
});
