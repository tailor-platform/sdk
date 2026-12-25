/**
 * E2E coverage for how far the PGlite test setup matches TailorDB's SQL.
 *
 * The same cases run on a deployed namespace and on PGlite loaded with the
 * kysely-type plugin's `pgliteSchemaPath` script and `stubVectorSimilarity`, through both
 * `mockTailordbWithPGlite` and `createKyselyPGlite`. A case TailorDB accepts
 * must read the same types and values on PGlite, and one it rejects must be
 * rejected by the mocks' SQL check, apart from the known gaps listed below.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { PGlite } from "@electric-sql/pglite";
import { UNSUPPORTED_SQL, unsupportedSqlMessage } from "@tailor-platform/shared/tailordb-sql";
import { describe, expect, test } from "vitest";
import { importTypeScriptFile } from "../src/cli/commands/tailordb/migrate/test-helpers/typescript-module";
import { Decimal } from "../src/runtime";
import { mockTailordbWithPGlite } from "../src/vitest/mocks/tailordb-pglite";
import { createKyselyPGlite } from "../src/vitest/pglite-kysely";
import { stubVectorSimilarity } from "../src/vitest/pglite-vector-similarity";
import { CLI_BUDGET_MS, cliTestTimeout, runCli } from "./cli";
import {
  CASES,
  type CaseName,
  type Outcome,
  type ParityDB,
  namespaceDatabases,
  runCases,
} from "./fixtures/sql-parity/cases";
import { MigrationWorkspace } from "./migration-workspace";

const CASES_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "sql-parity",
  "cases.ts",
);

function documented(gap: string, docs = "packages/sdk/docs/testing.md"): string {
  return `${gap}, which ${docs} documents`;
}

const DECIMAL_AVG_SCALE = documented("TailorDB rounds a decimal AVG to the column's scale");
const DECIMAL_RESULT_SCALE = documented(
  "TailorDB rounds decimal SUM, MIN, MAX, and arithmetic results to six decimal places",
);
const DECIMAL_EXPONENT = documented("TailorDB reads a decimal below 0.000001 in exponent notation");
const DECIMAL_ZERO = documented("TailorDB reads a decimal zero as 0");
const DECIMAL_LITERAL = documented(
  "TailorDB reads a decimal literal in the select list as a float",
  "packages/sdk/docs/testing.md and packages/sdk/docs/configuration.md",
);
const DECIMAL_ARRAY_WRITE = documented(
  "TailorDB keeps the digits of decimal array elements beyond the column's scale",
  "packages/sdk/docs/testing.md, packages/sdk/docs/services/tailordb/index.md, packages/sdk/docs/services/tailordb/migration.md, and packages/sdk/docs/services/resolver.md",
);

const KNOWN_GAPS: Partial<Record<CaseName, string>> = {
  rateRows: DECIMAL_EXPONENT,
  zeroPrice: DECIMAL_ZERO,
  decimalArrayWrite: DECIMAL_ARRAY_WRITE,
  avgPrice: DECIMAL_AVG_SCALE,
  avgPriceDecimal: DECIMAL_AVG_SCALE,
  sumPrice: DECIMAL_RESULT_SCALE,
  minMaxPrice: DECIMAL_RESULT_SCALE,
  minMaxRate: DECIMAL_RESULT_SCALE,
  priceTimesTwo: DECIMAL_RESULT_SCALE,
  priceDividedByThree: DECIMAL_RESULT_SCALE,
  qtyTimesDecimalLiteral: DECIMAL_LITERAL,
  avgQtyTimesDecimalLiteral: DECIMAL_LITERAL,
  priceTimesDecimalLiteral: DECIMAL_LITERAL,
  vectorNonVectorField: documented(
    "the TailorDB test mocks do not know which fields are vector fields",
    "packages/sdk/docs/testing.md and packages/sdk/docs/services/tailordb/sql.md",
  ),
  vectorGrouped: documented(
    "the TailorDB test mocks accept ORDER BY vector_similarity in a grouped query",
    "packages/sdk/docs/testing.md and packages/sdk/docs/services/tailordb/sql.md",
  ),
  vectorParameterColumn:
    "the TailorDB test mocks accept a vector_similarity whose column is not a name",
  returningLiteral: documented(
    "TailorDB returns NULL for an expression in RETURNING",
    "packages/sdk/docs/testing.md and packages/sdk/docs/services/tailordb/sql.md",
  ),
};

const LOCAL_PATHS = ["mockTailordbWithPGlite", "createKyselyPGlite"] as const;

type Outcomes = Partial<Record<CaseName, Outcome>>;

function sameResult(a: Outcome, b: Outcome): boolean {
  if (!a.accepted || !b.accepted) return a.accepted === b.accepted;
  return isDeepStrictEqual(a.rows, b.rows);
}

function rejectedByCheck(outcome: Outcome): boolean {
  return (
    !outcome.accepted &&
    LOCAL_PATHS.some((mock) => outcome.error.startsWith(`${mock}: TailorDB does not accept `))
  );
}

function show(outcome: Outcome): string {
  return JSON.stringify(outcome);
}

describe("E2E: SQL parity between PGlite and TailorDB", { concurrent: false }, () => {
  const ws = new MigrationWorkspace("sql");
  ws.register();
  let schema: string | undefined;

  async function runOnPGlite(run: (pglite: PGlite) => Promise<Outcomes>): Promise<Outcomes> {
    if (schema === undefined) throw new Error("The PGlite schema was not generated");
    const pglite = new PGlite();
    try {
      await pglite.exec(schema);
      await stubVectorSimilarity(pglite);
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
      const generated = pgliteSchema[ws.tailordbName];
      if (generated === undefined) {
        throw new Error(`No PGlite schema for ${ws.tailordbName}`);
      }
      expect(generated).toContain('CREATE TABLE IF NOT EXISTS "Line"');
      schema = generated;
    },
    cliTestTimeout(CLI_BUDGET_MS.local, CLI_BUDGET_MS.deploy, CLI_BUDGET_MS.local),
  );

  test(
    "reads what TailorDB reads and rejects what it rejects",
    async ({ signal }) => {
      fs.mkdirSync(ws.scriptsDir, { recursive: true });
      fs.copyFileSync(CASES_PATH, path.join(ws.scriptsDir, "cases.ts"));
      const platform = (await ws.runFunctionScript(
        `import { namespaceDatabases, runCases } from "./cases";

export default async function main() {
  return runCases(namespaceDatabases(${JSON.stringify(ws.tailordbName)}));
}
`,
        signal,
      )) as Outcomes;
      const local = {
        mockTailordbWithPGlite: await runOnPGlite(async (pglite) => {
          using _mock = mockTailordbWithPGlite({ namespaces: { [ws.tailordbName]: pglite } });
          return await runCases(namespaceDatabases(ws.tailordbName));
        }),
        createKyselyPGlite: await runOnPGlite((pglite) =>
          runCases({
            plain: createKyselyPGlite<ParityDB>(pglite),
            decimal: createKyselyPGlite<ParityDB>(pglite, { decimal: Decimal }),
          }),
        ),
      };

      const failures: string[] = [];
      for (const name of Object.keys(CASES) as CaseName[]) {
        const onPlatform = platform[name];
        const viaMock = local.mockTailordbWithPGlite[name];
        const viaKysely = local.createKyselyPGlite[name];
        if (!onPlatform || !viaMock || !viaKysely) {
          failures.push(`${name}: missing from a run`);
          continue;
        }
        const expectedAccepted = CASES[name].platform === "accepts";
        if (onPlatform.accepted !== expectedAccepted) {
          failures.push(
            `${name}: TailorDB was expected to ${expectedAccepted ? "accept" : "reject"} it: ${show(onPlatform)}`,
          );
        }
        if (!sameResult(viaMock, viaKysely)) {
          failures.push(
            `${name}: mockTailordbWithPGlite ${show(viaMock)} but createKyselyPGlite ${show(viaKysely)}`,
          );
        }
        const gap = KNOWN_GAPS[name];
        if (gap !== undefined) {
          if (sameResult(onPlatform, viaMock)) {
            failures.push(`${name}: now matches TailorDB; remove its KNOWN_GAPS entry ("${gap}")`);
          } else if (onPlatform.accepted && rejectedByCheck(viaMock)) {
            failures.push(`${name}: the mocks reject SQL TailorDB accepts: ${show(viaMock)}`);
          }
        } else if (onPlatform.accepted) {
          if (!sameResult(onPlatform, viaMock)) {
            failures.push(`${name}: TailorDB ${show(onPlatform)} but PGlite ${show(viaMock)}`);
          }
        } else {
          for (const mock of LOCAL_PATHS) {
            const outcome = local[mock][name];
            if (outcome && !rejectedByCheck(outcome)) {
              failures.push(`${name}: TailorDB rejects it, but ${mock} ran ${show(outcome)}`);
            }
          }
        }
      }
      const checkErrors = Object.values(local.mockTailordbWithPGlite).flatMap((outcome) =>
        outcome.accepted ? [] : [outcome.error],
      );
      for (const construct of Object.values(UNSUPPORTED_SQL)) {
        if (!checkErrors.some((error) => error.includes(unsupportedSqlMessage(construct)))) {
          failures.push(`no case reaches the mocks' check for ${construct}`);
        }
      }
      expect(failures).toEqual([]);
    },
    cliTestTimeout(CLI_BUDGET_MS.script),
  );
});
