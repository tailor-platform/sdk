import {
  unsupportedSqlMessage,
  unsupportedStatementConstruct,
} from "@tailor-platform/shared/tailordb-sql";

type TailordbMockName =
  | "createKyselyMock"
  | "createKyselyPGlite"
  | "mockTailordb"
  | "mockTailordbWithPGlite";

/**
 * Throw, as TailorDB fails the query at runtime, when a statement uses SQL that TailorDB rejects.
 * @param mock - The mock the statement was sent to, named in the error
 * @param sql - The statement
 */
export function assertTailordbAccepts(mock: TailordbMockName, sql: string): void {
  const construct = unsupportedStatementConstruct(sql);
  if (construct !== null) throw new Error(`${mock}: ${unsupportedSqlMessage(construct)}\n${sql}`);
}
