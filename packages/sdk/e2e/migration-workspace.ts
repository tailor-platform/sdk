import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import { aroundAll } from "vitest";
import { e2eWorkspaceName } from "../scripts/cleanup-e2e-selection";
import { resourceTrn } from "../src/cli/commands/deploy/label";
import { migrationWorkflowResourceName } from "../src/cli/commands/deploy/tailordb/migration-workflow";
import {
  formatMigrationNumber,
  getMigrationFilePath,
  getMigrationFiles,
} from "../src/cli/commands/tailordb/migrate/snapshot";
import {
  MIGRATION_LABEL_KEY,
  parseMigrationLabelNumber,
} from "../src/cli/commands/tailordb/migrate/types";
import { initOperatorClient, isNotFoundError, type OperatorClient } from "../src/cli/shared/client";
import { loadAccessToken } from "../src/cli/shared/context";
import { linkSdk } from "../src/cli/shared/test-helpers/consumer-project";
import { CLI_BUDGET_MS, type CliResult, cliTestTimeout, runCli, tryCli } from "./cli";
import {
  WORKSPACE_CREATION_ALLOWANCE_MS,
  createTrackedWorkspace,
  trackTempDir,
} from "./globalSetup";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const FIXTURE_DIR = path.join(__dirname, "fixtures", "migration");

// A deploy killed mid data migration cannot roll back, and the leftover remote schema fails
// all later deploys closed, so each test outlasts the CLI calls it makes.
export const GENERATE_TEST_TIMEOUT_MS = cliTestTimeout(CLI_BUDGET_MS.local);
export const DEPLOY_TEST_TIMEOUT_MS = cliTestTimeout(CLI_BUDGET_MS.deploy);
export const GENERATE_AND_DEPLOY_TEST_TIMEOUT_MS = cliTestTimeout(
  CLI_BUDGET_MS.local,
  CLI_BUDGET_MS.deploy,
);

const BASE_USER_FIELDS = ["name: db.string()", "email: db.string().unique()"];

const MACHINE_USER = "migration-executor";

/**
 * Merge the steps of a generated migrate.ts into one step running the same functions in order.
 * Each step of a migration runs as its own Platform job.
 * @param script - Generated migrate.ts source that exports `steps`
 * @returns Source whose `steps` holds one step
 */
export function mergeStepsIntoOne(script: string): string {
  const stepsBlock = /export const steps = \{\n([\s\S]*?)\n\} satisfies MigrationSteps;/.exec(
    script,
  );
  if (!stepsBlock) throw new Error("Generated migrate.ts does not export steps");
  const names = [...stepsBlock[1]!.matchAll(/^ {2}(\w+): \{/gm)].map((match) => match[1]!);
  if (names.length < 2) throw new Error(`Expected at least two steps, found ${names.length}`);
  const calls = names.map((name) => `    await ${name}(trx);`).join("\n");
  return script.replace(
    stepsBlock[0],
    `export const steps = {\n  all: {\n    run: async (trx: Transaction) => {\n${calls}\n    },\n  },\n} satisfies MigrationSteps;`,
  );
}

/**
 * A workspace, fixture directory and TailorDB namespace owned by one migration test file.
 * Each file creates its own so files can run in parallel.
 */
export class MigrationWorkspace {
  workspaceId!: string;
  client!: OperatorClient;
  tempDir!: string;
  readonly tailordbName: string;
  readonly workspaceName: string;
  private readonly appName: string;
  private scriptCount = 0;

  /**
   * @param suffix - Distinguishes this file's workspace and namespace from the other migration files
   */
  constructor(suffix: string) {
    const testRunId = Date.now().toString(36);
    this.appName = `migration-e2e-${suffix}-${testRunId}`;
    this.workspaceName = e2eWorkspaceName(testRunId, { suffix });
    this.tailordbName = `testdb-${suffix}-${testRunId}`;
  }

  get migrationsDir(): string {
    return path.join(this.tempDir, "migrations");
  }

  get scriptsDir(): string {
    return path.join(this.tempDir, "scripts");
  }

  /**
   * Create the workspace and fixture directory around the enclosing describe block.
   * Call once inside that block.
   */
  register(): void {
    aroundAll(async (runSuite) => {
      this.client = await initOperatorClient(await loadAccessToken());
      this.workspaceId = await createTrackedWorkspace(this.client, this.workspaceName);
      process.env.TAILOR_PLATFORM_WORKSPACE_ID = this.workspaceId;

      using tmp = tempDir("migration-e2e-");
      this.tempDir = tmp.dir;
      trackTempDir(this.tempDir);
      this.copyFixture();

      await runSuite();
    }, WORKSPACE_CREATION_ALLOWANCE_MS);
  }

  private copyFixture(): void {
    const destTailordb = path.join(this.tempDir, "tailordb");
    fs.mkdirSync(destTailordb, { recursive: true });
    fs.copyFileSync(
      path.join(FIXTURE_DIR, "tailordb", "user.ts"),
      path.join(destTailordb, "user.ts"),
    );

    fs.mkdirSync(this.migrationsDir, { recursive: true });

    fs.writeFileSync(
      path.join(this.tempDir, "package.json"),
      JSON.stringify({ type: "module" }, null, 2),
    );

    linkSdk(this.tempDir);
  }

  /**
   * Copy a fixture table file next to user.ts.
   * @param fileName - File under fixtures/migration/tailordb
   */
  addTableFixture(fileName: string): void {
    fs.copyFileSync(
      path.join(FIXTURE_DIR, "tailordb", fileName),
      path.join(this.tempDir, "tailordb", fileName),
    );
  }

  /**
   * Create config file from template with placeholders replaced
   * @returns Path to the created config file
   */
  createConfig(): string {
    const template = fs.readFileSync(path.join(FIXTURE_DIR, "config.template.ts"), "utf-8");
    const config = template
      .replace(/\{\{APP_NAME\}\}/g, this.appName)
      .replace(/\{\{TAILORDB_NAME\}\}/g, this.tailordbName);

    const configPath = path.join(this.tempDir, "tailor.config.ts");
    fs.writeFileSync(configPath, config);
    return configPath;
  }

  /**
   * Rewrite the User table with `name` and `email` plus the given fields
   * @param fieldLines - Extra field declarations, e.g. `role: db.string({ optional: true })`
   */
  writeUserTable(fieldLines: string[]): void {
    const fields = [...BASE_USER_FIELDS, ...fieldLines].map((line) => `  ${line},`).join("\n");
    fs.writeFileSync(
      path.join(this.tempDir, "tailordb", "user.ts"),
      `import { db, unsafeAllowAllGqlPermission, unsafeAllowAllTypePermission } from "@tailor-platform/sdk";

export const user = db.table("User", {
${fields}
}).permission(unsafeAllowAllTypePermission).gqlPermission(unsafeAllowAllGqlPermission);

export type user = typeof user;
`,
    );
  }

  /**
   * Edit migration script to replace its TODO placeholders with test values
   * @param migrationNumber - Migration number
   * @param replacements - Field name to value replacements
   */
  editMigrationScript(migrationNumber: number, replacements: Record<string, string>): void {
    const migratePath = getMigrationFilePath(this.migrationsDir, migrationNumber, "migrate");

    if (!fs.existsSync(migratePath)) {
      throw new Error(`Migration script not found: ${migratePath}`);
    }

    let content = fs.readFileSync(migratePath, "utf-8");
    for (const [fieldName, value] of Object.entries(replacements)) {
      // Replace patterns like: fieldName: TODO("..."),
      const pattern = new RegExp(`(${fieldName}:\\s*)TODO\\("[^"]*"\\)(,?)`, "g");
      content = content.replace(pattern, `$1${value}$2`);
    }
    fs.writeFileSync(migratePath, content);
  }

  /**
   * Overwrite a migration's migrate.ts with the given script body.
   * @param migrationNumber - Migration number
   * @param body - Full TypeScript source to write
   */
  overwriteMigrationScript(migrationNumber: number, body: string): void {
    fs.writeFileSync(getMigrationFilePath(this.migrationsDir, migrationNumber, "migrate"), body);
  }

  /**
   * @returns The highest migration number in the migrations directory
   */
  latestMigrationNumber(): number {
    return Math.max(...getMigrationFiles(this.migrationsDir).map((file) => file.number));
  }

  /**
   * Run the generate CLI command via subprocess
   * @param signal - The calling test's signal
   * @param extraArgs - Arguments appended to the command, e.g. `--rename`
   */
  async runGenerate(signal: AbortSignal | undefined, extraArgs: string[] = []): Promise<void> {
    await runCli([...this.generateArgs(), ...extraArgs], {
      cwd: this.tempDir,
      timeoutMs: CLI_BUDGET_MS.local,
      signal,
    });
  }

  /**
   * Run the generate CLI command, returning the result instead of throwing when it exits
   * with an error, so callers can assert on an expected failure.
   * @param signal - The calling test's signal
   * @returns Whether generate succeeded and its combined output
   */
  tryGenerate(signal: AbortSignal | undefined): Promise<CliResult> {
    return tryCli(this.generateArgs(), {
      cwd: this.tempDir,
      timeoutMs: CLI_BUDGET_MS.local,
      signal,
    });
  }

  /**
   * Run `tailordb migration script` to write migrate.ts, db.ts and db.pglite.ts into a generated migration
   * @param migrationNumber - Migration number
   * @param signal - The calling test's signal
   */
  async runScript(migrationNumber: number, signal: AbortSignal | undefined): Promise<void> {
    await runCli(
      [
        "tailordb",
        "migration",
        "script",
        formatMigrationNumber(migrationNumber),
        "--config",
        this.createConfig(),
      ],
      { cwd: this.tempDir, timeoutMs: CLI_BUDGET_MS.local, signal },
    );
  }

  /**
   * Run the deploy CLI command via subprocess
   * @param signal - The calling test's signal
   * @param timeoutMs - Budget for the deploy
   * @returns The finished deploy's result
   */
  runDeploy(
    signal: AbortSignal | undefined,
    timeoutMs: number = CLI_BUDGET_MS.deploy,
  ): Promise<CliResult> {
    return runCli(this.deployArgs(), { cwd: this.tempDir, timeoutMs, signal });
  }

  /**
   * Run the deploy CLI command, returning the result instead of throwing so callers
   * can assert on an expected failure. A deploy killed for exceeding its budget still
   * rejects: it did not fail, it was interrupted.
   * @param signal - The calling test's signal
   * @param timeoutMs - Budget for the deploy
   * @returns Whether deploy succeeded and its combined output
   */
  tryDeploy(
    signal: AbortSignal | undefined,
    timeoutMs: number = CLI_BUDGET_MS.deploy,
  ): Promise<CliResult> {
    return tryCli(this.deployArgs(), { cwd: this.tempDir, timeoutMs, signal });
  }

  /**
   * Run statements against this file's namespace with `tailor function run`.
   * @param body - Statements run with `db`, a Kysely instance on the namespace; a returned value must be JSON
   * @param signal - The calling test's signal
   * @returns The value the statements return
   */
  runTailorDBScript(body: string, signal: AbortSignal | undefined): Promise<unknown> {
    return this.runFunctionScript(
      `import { Kysely, TailordbDialect } from "@tailor-platform/sdk/kysely";

export default async function main() {
  const db = new Kysely<any>({
    dialect: new TailordbDialect(new tailordb.Client({ namespace: ${JSON.stringify(this.tailordbName)} })),
  });
${body}
}
`,
      signal,
    );
  }

  /**
   * Run a script with `tailor function run` as the migration machine user.
   * @param source - Module whose default export runs; it is written under `<tempDir>/scripts`, so it can import files placed there, and a returned value must be JSON
   * @param signal - The calling test's signal
   * @returns The value the script returns
   */
  async runFunctionScript(source: string, signal: AbortSignal | undefined): Promise<unknown> {
    const scriptPath = path.join(this.scriptsDir, `script-${++this.scriptCount}.ts`);
    fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
    fs.writeFileSync(scriptPath, source);
    const result = await runCli(
      [
        "function",
        "run",
        scriptPath,
        "--config",
        this.createConfig(),
        "--workspace-id",
        this.workspaceId,
        "--machine-user",
        MACHINE_USER,
        "--json",
      ],
      { cwd: this.tempDir, timeoutMs: CLI_BUDGET_MS.script, signal },
    );
    const { result: returned } = JSON.parse(result.stdout) as { result?: string };
    return returned ? JSON.parse(returned) : undefined;
  }

  private generateArgs(): string[] {
    return ["tailordb", "migration", "generate", "--config", this.createConfig(), "--yes"];
  }

  private deployArgs(): string[] {
    return ["deploy", "--config", this.createConfig(), "--workspace-id", this.workspaceId, "--yes"];
  }

  /**
   * Generate and deploy the fixture's User table.
   * @param signal - The calling test's signal
   * @returns The deployed User table's field names
   */
  async deployInitialSchema(signal: AbortSignal | undefined): Promise<string[]> {
    await this.runGenerate(signal);
    await this.runDeploy(signal);
    return this.getTailorDBTypeFields("User");
  }

  /**
   * Add a required `verificationMarker` field to User and generate its migration.
   * @param signal - The calling test's signal
   * @returns The numbers of the migrations in the migrations directory
   */
  async generateVerificationMigration(signal: AbortSignal | undefined): Promise<number[]> {
    this.writeUserTable(["role: db.string({ optional: true })", "verificationMarker: db.string()"]);
    await this.runGenerate(signal);
    return getMigrationFiles(this.migrationsDir).map((file) => file.number);
  }

  /**
   * Run pending migrations against a designated E2E target workspace.
   * @param targetWorkspaceId - Empty throwaway workspace retained for assertions
   * @param assertionPath - Post-migration assertion script
   * @param signal - The calling test's signal
   */
  async runMigrationTest(
    targetWorkspaceId: string,
    assertionPath: string,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    await runCli(
      [
        "tailordb",
        "migration",
        "test",
        "--config",
        this.createConfig(),
        "--workspace-id",
        this.workspaceId,
        "--target-workspace-id",
        targetWorkspaceId,
        "--data",
        "seed",
        "--assert",
        assertionPath,
        "--yes",
      ],
      { cwd: this.tempDir, timeoutMs: CLI_BUDGET_MS.deploy, signal },
    );
  }

  /**
   * List all TailorDB service namespaces in the workspace
   * @returns List of TailorDB service namespace names
   */
  async listTailorDBServiceNames(): Promise<string[]> {
    const services: string[] = [];
    let pageToken = "";
    do {
      const resp = await this.client.listTailorDBServices({
        workspaceId: this.workspaceId,
        pageToken,
      });
      for (const svc of resp.tailordbServices) {
        if (svc.namespace?.name) {
          services.push(svc.namespace.name);
        }
      }
      pageToken = resp.nextPageToken;
    } while (pageToken);
    return services;
  }

  /**
   * List all TailorDB table names in the test namespace
   * @returns List of table names
   */
  async listTailorDBTypeNames(): Promise<string[]> {
    const types: string[] = [];
    let pageToken = "";
    do {
      const resp = await this.client.listTailorDBTypes({
        workspaceId: this.workspaceId,
        namespaceName: this.tailordbName,
        pageToken,
      });
      for (const t of resp.tailordbTypes) {
        if (t.name) {
          types.push(t.name);
        }
      }
      pageToken = resp.nextPageToken;
    } while (pageToken);
    return types;
  }

  /**
   * Get field names for a table in the test namespace
   * @param tableName - Table name
   * @returns List of field names
   */
  async getTailorDBTypeFields(tableName: string): Promise<string[]> {
    const resp = await this.client.getTailorDBType({
      workspaceId: this.workspaceId,
      namespaceName: this.tailordbName,
      tailordbTypeName: tableName,
    });
    return Object.keys(resp.tailordbType?.schema?.fields ?? {});
  }

  /**
   * Read the labels on the TailorDB service metadata.
   * @returns The namespace's labels
   */
  async namespaceLabels(): Promise<Record<string, string>> {
    const { metadata } = await this.client.getMetadata({
      trn: resourceTrn(this.workspaceId, "tailordb", this.tailordbName),
    });
    return metadata?.labels ?? {};
  }

  /**
   * Read the applied migration checkpoint number from the TailorDB service metadata.
   * @returns The applied migration number, or null if no checkpoint label is set
   */
  async getMigrationCheckpoint(): Promise<number | null> {
    const label = (await this.namespaceLabels())[MIGRATION_LABEL_KEY];
    return label ? parseMigrationLabelNumber(label) : null;
  }

  /**
   * @param migrationNumber - Migration number
   * @returns Whether the migration's temporary workflow still exists
   */
  async migrationWorkflowExists(migrationNumber: number): Promise<boolean> {
    try {
      await this.client.getWorkflowByName({
        workspaceId: this.workspaceId,
        workflowName: migrationWorkflowResourceName(this.tailordbName, migrationNumber),
      });
      return true;
    } catch (error) {
      if (isNotFoundError(error)) return false;
      throw error;
    }
  }
}
