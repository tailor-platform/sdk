/**
 * E2E coverage for how far the PGlite test setup matches TailorDB's SQL.
 *
 * The same cases run on a deployed namespace and on PGlite loaded with the
 * kysely-type plugin's `pgliteSchemaPath` script, through both
 * `mockTailordbWithPGlite` and `createKyselyPGlite`. Each case must be accepted
 * or rejected alike and read the same types and values, apart from the known
 * gaps listed below.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, test } from "vitest";
import { importTypeScriptFile } from "../src/cli/commands/tailordb/migrate/test-helpers/typescript-module";
import { createGetDB } from "../src/kysely";
import { Decimal } from "../src/runtime";
import { mockTailordbWithPGlite } from "../src/vitest/mocks/tailordb-pglite";
import { createKyselyPGlite } from "../src/vitest/pglite-kysely";
import { CLI_BUDGET_MS, cliTestTimeout, runCli } from "./cli";
import {
  CASES,
  type CaseName,
  type Outcome,
  type ParityDatabases,
  type ParityDB,
  runCases,
} from "./fixtures/sql-parity/cases";
import { MigrationWorkspace } from "./migration-workspace";

const CASES_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "sql-parity",
  "cases.ts",
);

const DECIMAL_AVG_SCALE = "TailorDB rounds a decimal AVG to the column's scale";
const DECIMAL_RESULT_SCALE = "TailorDB returns a computed decimal with six decimal places";
const DECIMAL_LITERAL = "TailorDB reads a decimal literal in the select list as a float";
const MOCKS_ACCEPT = "the TailorDB test mocks accept SQL that TailorDB rejects";

const KNOWN_GAPS: Partial<Record<CaseName, string>> = {
  avgPrice: DECIMAL_AVG_SCALE,
  avgPriceDecimal: DECIMAL_AVG_SCALE,
  sumPrice: DECIMAL_RESULT_SCALE,
  minMaxPrice: DECIMAL_RESULT_SCALE,
  priceTimesTwo: DECIMAL_RESULT_SCALE,
  qtyTimesDecimalLiteral: DECIMAL_LITERAL,
  avgQtyTimesDecimalLiteral: DECIMAL_LITERAL,
  vectorOrderBy: "PGlite has no vector_similarity function",
  castOperator: MOCKS_ACCEPT,
  selectListParameter: MOCKS_ACCEPT,
  orderByAggregate: MOCKS_ACCEPT,
  doNothingWithoutTarget: MOCKS_ACCEPT,
  aggregateArithmetic: MOCKS_ACCEPT,
  isDistinctFrom: MOCKS_ACCEPT,
};

type Outcomes = Partial<Record<CaseName, Outcome>>;

function sameResult(a: Outcome, b: Outcome): boolean {
  if (!a.accepted || !b.accepted) return a.accepted === b.accepted;
  return isDeepStrictEqual(a.rows, b.rows);
}

describe("E2E: SQL parity between PGlite and TailorDB", { concurrent: false }, () => {
  const ws = new MigrationWorkspace("sql");
  ws.register();
  let schema = "";

  function getDBs(): ParityDatabases {
    return {
      plain: createGetDB<Record<string, ParityDB>>()(ws.tailordbName),
      decimal: createGetDB<Record<string, ParityDB>>({ decimal: Decimal })(ws.tailordbName),
    };
  }

  async function runOnPGlite(run: (pglite: PGlite) => Promise<Outcomes>): Promise<Outcomes> {
    const pglite = new PGlite();
    try {
      await pglite.exec(schema);
      return await run(pglite);
    } finally {
      await pglite.close();
    }
  }

  test(
    "deploys the Line table and generates its PGlite schema",
    async ({ signal }) => {
      ws.addTableFixture("line.ts");
      await ws.deployInitialSchema(signal);
      await runCli(["generate", "--config", ws.createConfig()], {
        cwd: ws.tempDir,
        timeoutMs: CLI_BUDGET_MS.local,
        signal,
      });

      const { pgliteSchema } = (await importTypeScriptFile(
        path.join(ws.tempDir, "generated", "tailordb.pglite.ts"),
      )) as { pgliteSchema: Record<string, string> };
      schema = pgliteSchema[ws.tailordbName] ?? "";
      expect(schema).toContain('CREATE TABLE IF NOT EXISTS "Line"');
    },
    cliTestTimeout(CLI_BUDGET_MS.local, CLI_BUDGET_MS.deploy, CLI_BUDGET_MS.local),
  );

  test(
    "reads what TailorDB reads and rejects what it rejects",
    async ({ signal }) => {
      fs.mkdirSync(ws.scriptsDir, { recursive: true });
      fs.copyFileSync(CASES_PATH, path.join(ws.scriptsDir, "cases.ts"));
      const namespace = JSON.stringify(ws.tailordbName);
      const platform = (await ws.runFunctionScript(
        `import { createGetDB } from "@tailor-platform/sdk/kysely";
import { Decimal } from "@tailor-platform/sdk/runtime";
import { runCases } from "./cases";

export default async function main() {
  return runCases({
    plain: createGetDB()(${namespace}),
    decimal: createGetDB({ decimal: Decimal })(${namespace}),
  });
}
`,
        signal,
      )) as Outcomes;

      const viaGetDB = await runOnPGlite(async (pglite) => {
        using _mock = mockTailordbWithPGlite({ namespaces: { [ws.tailordbName]: pglite } });
        return runCases(getDBs());
      });
      const viaKysely = await runOnPGlite((pglite) =>
        runCases({
          plain: createKyselyPGlite<ParityDB>(pglite),
          decimal: createKyselyPGlite<ParityDB>(pglite, { decimal: Decimal }),
        }),
      );

      const failures: string[] = [];
      for (const name of Object.keys(CASES) as CaseName[]) {
        const onPlatform = platform[name];
        const onPGlite = viaGetDB[name];
        const onKysely = viaKysely[name];
        if (!onPlatform || !onPGlite || !onKysely) {
          failures.push(`${name}: missing from a run`);
          continue;
        }
        const show = (outcome: Outcome) => JSON.stringify(outcome);
        if (onPlatform.accepted !== (CASES[name].platform === "accepts")) {
          failures.push(
            `${name}: TailorDB was expected to ${CASES[name].platform}: ${show(onPlatform)}`,
          );
        }
        if (!sameResult(onPGlite, onKysely)) {
          failures.push(
            `${name}: mockTailordbWithPGlite ${show(onPGlite)} but createKyselyPGlite ${show(onKysely)}`,
          );
        }
        const gap = KNOWN_GAPS[name];
        const matches = sameResult(onPlatform, onPGlite);
        if (gap === undefined && !matches) {
          failures.push(`${name}: TailorDB ${show(onPlatform)} but PGlite ${show(onPGlite)}`);
        } else if (gap !== undefined && matches) {
          failures.push(`${name}: now matches TailorDB; remove its KNOWN_GAPS entry ("${gap}")`);
        }
      }
      expect(failures).toEqual([]);
    },
    cliTestTimeout(CLI_BUDGET_MS.script),
  );
});
