import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { MigrateGenerateResult } from "@tailor-platform/sdk/cli";

const exampleDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const repoDir = path.resolve(exampleDir, "..");
const tailorBin = path.resolve(
  exampleDir,
  "node_modules",
  ".bin",
  process.platform === "win32" ? "tailor.cmd" : "tailor",
);

let stdout: string;
try {
  stdout = execFileSync(
    tailorBin,
    ["tailordb", "migration", "generate", "-c", "tailor.config.ts", "--yes", "--json"],
    // Without a terminal on stdin, generate does not open migrate.ts in $EDITOR.
    { cwd: exampleDir, stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" },
  );
} catch (error) {
  process.exit((error as { status?: number }).status ?? 1);
}

const result = JSON.parse(stdout) as MigrateGenerateResult;
if (result.changed) {
  const files = result.migrations.flatMap((migration) =>
    [
      migration.schemaPath,
      migration.diffPath,
      migration.migratePath,
      migration.dbTypesPath,
      migration.pgliteSchemaPath,
    ].filter((file): file is string => file !== null),
  );
  const scripts = result.migrations.flatMap((migration) =>
    migration.migratePath === null ? [] : [migration.migratePath],
  );
  console.error(
    "\nexample/migrations does not record the current example tables. 'tailor tailordb migration generate' wrote:",
  );
  for (const file of files) {
    console.error(`  ${path.relative(repoDir, path.resolve(exampleDir, file))}`);
  }
  for (const script of scripts) {
    console.error(
      `Replace every TODO() in ${path.relative(repoDir, path.resolve(exampleDir, script))} before committing: 'tailor deploy' rejects a migration script that still has one.`,
    );
  }
  console.error(
    "Commit these files. To give a migration a description, delete the new migration directories and run\n" +
      "'pnpm exec tailor tailordb migration generate -c tailor.config.ts --yes --name <description>' in example/ instead.",
  );
  process.exit(1);
}
