import { readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, test } from "vitest";

const CLI_ROOT = path.resolve(import.meta.dirname, "../..");
const MUTATING_TAILORDB_CALL = /\.(?:create|update|delete)TailorDB[A-Za-z]*\(/;

const ALLOWED_FILES = [
  "commands/tailordb/migrate/snapshot-apply.ts",
  "deploy/tailordb-replication.ts",
  "deploy/tailordb/apply.ts",
  "deploy/tailordb/migration-execution.ts",
  "deploy/tailordb/migration-local-definitions.ts",
  "deploy/tailordb/migration-phases.ts",
  "deploy/tailordb/migration-preparation.ts",
  "deploy/tailordb/migration-rollback.ts",
  "deploy/tailordb/table-deletions.ts",
];

function productionFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      return /^(?:test-helpers|__test_fixtures__)$/.test(entry.name) ? [] : productionFiles(file);
    }
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [file] : [];
  });
}

describe("calls that change TailorDB in the Platform", () => {
  test("come only from the files that run the deploy", () => {
    const callers = productionFiles(CLI_ROOT)
      .filter((file) => MUTATING_TAILORDB_CALL.test(readFileSync(file, "utf8")))
      .map((file) => path.relative(CLI_ROOT, file).split(path.sep).join("/"))
      .toSorted();
    expect(callers).toEqual(ALLOWED_FILES);
  });
});
