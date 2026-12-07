import {
  rejectedSqlText,
  unsupportedSqlMessage,
  unsupportedStatementConstruct,
} from "@tailor-platform/shared/tailordb-sql";

type TailordbMockName =
  | "createKyselyMock"
  | "createKyselyPGlite"
  | "mockTailordb"
  | "mockTailordbWithPGlite";

// Listed rather than aliased to the shared construct type, which runs the declaration build out of
// heap; pglite-kysely.test-d.ts keeps the two equal.
/**
 * The name of a construct the TailorDB mocks throw on, such as `"cast"` for a `::` cast or
 * `"scalarParameter"` for a parameter in the select list. A mock's error names the one to allow.
 *
 * **Beta:** This API may change in future releases.
 */
export type TailordbSqlConstruct =
  | "aggregateExpression"
  | "asNameParenthesis"
  | "case"
  | "cast"
  | "conflict"
  | "conflictTarget"
  | "distinct"
  | "isOther"
  | "nulls"
  | "orderBy"
  | "parenthesizedLimit"
  | "rowValue"
  | "scalarParameter"
  | "subquery"
  | "union"
  | "untypedLeft"
  | "using"
  | "vector"
  | "with";

/**
 * SQL to let through the TailorDB mocks' check for SQL TailorDB rejects, for when TailorDB has
 * started accepting it before the SDK is updated. The rest of the check still runs.
 *
 * **Beta:** This API may change in future releases.
 */
export interface TailordbSqlCheckOptions {
  /** Constructs to let through, such as `["scalarParameter"]`. */
  allow?: readonly TailordbSqlConstruct[];
  /** Functions to let through, in any case, such as `["coalesce"]`. */
  allowFunctions?: readonly string[];
}

/**
 * Throw, as TailorDB fails the query at runtime, when a statement uses SQL that TailorDB rejects.
 * @param mock - The mock the statement was sent to, named in the error
 * @param sql - The statement
 * @param options - SQL to let through
 */
export function assertTailordbAccepts(
  mock: TailordbMockName,
  sql: string,
  options: TailordbSqlCheckOptions,
): void {
  const rejected = unsupportedStatementConstruct(sql, options);
  if (rejected === null) return;
  const message = `${mock}: ${unsupportedSqlMessage(rejectedSqlText(rejected))}`;
  // "_" stands for a quoted name followed by `(`, which is not a function name to allow.
  if ("function" in rejected && rejected.function === "_") throw new Error(`${message}\n${sql}`);
  const option =
    "function" in rejected
      ? `allowFunctions: ["${rejected.function}"]`
      : `allow: ["${rejected.construct}"]`;
  throw new Error(
    `${message} If TailorDB has since started accepting it, pass \`${option}\` to ${mock}.\n${sql}`,
  );
}
