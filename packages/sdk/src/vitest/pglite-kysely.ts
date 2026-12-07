/**
 * Kysely adapter for running migration scripts against PGlite.
 *
 * Accepts the PGlite client structurally so the SDK does not depend on
 * `@electric-sql/pglite`; users install it themselves as a devDependency.
 */

import {
  type ColumnType,
  CompiledQuery,
  type DatabaseConnection,
  type Dialect,
  type Driver,
  Kysely,
  PGliteAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type QueryResult,
  type TransactionSettings,
} from "kysely";
import { deserializeDecimalRows, serializeDecimalQueryParams } from "./pglite-decimal";
import {
  deserializeTemporalRows,
  serializeTemporalParams,
  type PGliteField,
} from "./pglite-temporal";
import { assertTailordbAccepts, type TailordbSqlCheckOptions } from "./tailordb-sql";
import type { DecimalClass } from "#/kysely/decimal-client";

/**
 * Result of a {@link PGliteClient.query} call.
 *
 * **Beta:** This API may change in future releases.
 */
export interface PGliteQueryResult {
  /** Rows returned by the statement. */
  rows: unknown[];
  /** Number of rows an INSERT/UPDATE/DELETE touched. */
  affectedRows?: number | undefined;
  /** Postgres command tag of the statement (`"SELECT"`, `"INSERT"`, ...). */
  command?: string | undefined;
  /** Row count reported alongside the command tag. */
  rowCount?: number | undefined;
  /** Name and Postgres type OID of each returned column. */
  fields?: PGliteField[] | undefined;
}

/**
 * The subset of a `@electric-sql/pglite` `PGlite` instance used by
 * {@link createKyselyPGlite}. Any client with a compatible `query`/`close`
 * pair works.
 *
 * **Beta:** This API may change in future releases.
 */
export interface PGliteClient {
  /** Run a single SQL statement with positional (`$1`, `$2`, ...) parameters. */
  query(query: string, params?: unknown[]): Promise<PGliteQueryResult>;
  /** Release the underlying database. Called by `db.destroy()`. */
  close(): Promise<void>;
}

class PGliteConnection implements DatabaseConnection {
  readonly #client: PGliteClient;
  readonly #temporal: boolean;
  readonly #decimal: DecimalClass | undefined;
  readonly #allowed: TailordbSqlCheckOptions;

  constructor(
    client: PGliteClient,
    temporal: boolean,
    decimal: DecimalClass | undefined,
    allowed: TailordbSqlCheckOptions,
  ) {
    this.#client = client;
    this.#temporal = temporal;
    this.#decimal = decimal;
    this.#allowed = allowed;
  }

  async executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
    assertTailordbAccepts("createKyselyPGlite", compiledQuery.sql, this.#allowed);
    const result = await this.#client.query(
      compiledQuery.sql,
      serializeDecimalQueryParams(serializeTemporalParams(compiledQuery.parameters), this.#decimal),
    );
    const rows = this.#temporal ? deserializeTemporalRows(result.rows, result.fields) : result.rows;
    return {
      rows: deserializeDecimalRows(rows, result.fields, this.#decimal) as R[],
      numAffectedRows: BigInt(result.affectedRows ?? 0),
    };
  }

  streamQuery(): AsyncIterableIterator<QueryResult<never>> {
    throw new Error("createKyselyPGlite: streaming is not supported");
  }
}

class PGliteDriver implements Driver {
  readonly #client: PGliteClient;
  readonly #temporal: boolean;
  readonly #decimal: DecimalClass | undefined;
  readonly #allowed: TailordbSqlCheckOptions;

  constructor(
    client: PGliteClient,
    temporal: boolean,
    decimal: DecimalClass | undefined,
    allowed: TailordbSqlCheckOptions,
  ) {
    this.#client = client;
    this.#temporal = temporal;
    this.#decimal = decimal;
    this.#allowed = allowed;
  }

  async init(): Promise<void> {}

  async acquireConnection(): Promise<DatabaseConnection> {
    return new PGliteConnection(this.#client, this.#temporal, this.#decimal, this.#allowed);
  }

  async beginTransaction(
    connection: DatabaseConnection,
    settings: TransactionSettings,
  ): Promise<void> {
    const parts = settings.isolationLevel
      ? ["start transaction", `isolation level ${settings.isolationLevel}`]
      : ["begin"];
    if (settings.accessMode) {
      parts.push(settings.accessMode);
    }
    await connection.executeQuery(CompiledQuery.raw(parts.join(" ")));
  }

  async commitTransaction(connection: DatabaseConnection): Promise<void> {
    await connection.executeQuery(CompiledQuery.raw("commit"));
  }

  async rollbackTransaction(connection: DatabaseConnection): Promise<void> {
    await connection.executeQuery(CompiledQuery.raw("rollback"));
  }

  async releaseConnection(): Promise<void> {}

  async destroy(): Promise<void> {
    await this.#client.close();
  }
}

type WritableAs<S, W> = [S] extends [W] ? W : [W] extends [S] ? S : W | Exclude<S, W>;
type UnmigratedColumn<C> =
  C extends ColumnType<infer S, infer I, infer U>
    ? ColumnType<S, WritableAs<S, I>, WritableAs<S, U>>
    : C;

/**
 * `DB` as its rows stand before the migration script has run: every column
 * accepts on insert and update whatever it can still hold on read.
 *
 * **Beta:** This API may change in future releases.
 *
 * The generated `db.ts` types a column the migration makes required as
 * `ColumnType<T | null, T, T>`, and an enum whose values it narrows as
 * `ColumnType<Before, After, After>`, so `migrate.ts` cannot write a null
 * or a removed value into them — and neither can a test that has to stage
 * the rows the script converts. Type the PGlite instance with
 * `Unmigrated<Database>` to stage them; `main` still receives a
 * `Transaction<Database>`.
 * @example
 * ```typescript
 * const db = createKyselyPGlite<Unmigrated<Database>>(new PGlite());
 * await db.insertInto("User").values({ name: "a", email: null }).execute();
 * await db.transaction().execute((trx) => main(trx));
 * ```
 */
export type Unmigrated<DB> = {
  [T in keyof DB]: { [C in keyof DB[T]]: UnmigratedColumn<DB[T][C]> };
};

/**
 * Options for {@link createKyselyPGlite}.
 *
 * **Beta:** This API may change in future releases.
 */
export interface CreateKyselyPGliteOptions extends TailordbSqlCheckOptions {
  /**
   * Read date/datetime/time columns back as `Temporal.PlainDate`/`Temporal.Instant`/
   * `Temporal.PlainTime`, as a migration whose `db.ts` uses Temporal column types sees
   * them on the platform. Defaults to `false`.
   */
  temporal?: boolean;
  /**
   * The `Decimal` class to read numeric columns as, such as the one exported by
   * `@tailor-platform/sdk/runtime`, as a migration whose `db.ts` uses `Decimal` column types
   * sees them on the platform. `Decimal` values are also accepted as query parameters.
   * Defaults to the strings PGlite returns.
   */
  decimal?: DecimalClass;
}

/**
 * Create a Kysely instance backed by a PGlite in-memory Postgres, for
 * executing a migration script's queries against real data in tests.
 * Pass the migration's schema as the type argument — wrapped in
 * {@link Unmigrated} so the test can stage the rows the script has not yet
 * backfilled: `createKyselyPGlite<Unmigrated<Database>>(new PGlite())`.
 *
 * **Beta:** This API may change in future releases.
 *
 * PGlite runs full PostgreSQL while TailorDB supports a subset of it: a
 * `SELECT`, `INSERT`, `UPDATE`, `DELETE`, or `WITH` statement that uses SQL the
 * `no-unsupported-tailordb-sql` lint rule reports, such as `SELECT DISTINCT` or
 * `CASE`, throws here as it fails on the platform, including one that only
 * stages or checks rows; run those on the PGlite instance itself. Other SQL the
 * platform rejects still runs here and in `createKyselyMock`, so keep a
 * statement-level test (see `createKyselyMock`) for the query's shape.
 *
 * While a transaction is open, other queries on the returned Kysely instance
 * wait for it to finish. Inside the transaction, run every query on the
 * transaction (`trx`): a query on the returned instance there waits on itself
 * and never finishes.
 * @param client - A `PGlite` instance from `@electric-sql/pglite`
 * @param options - Adapter options, and SQL TailorDB rejects to let through
 * @returns A Kysely instance that executes queries on the client and closes it on `destroy()`
 * @example
 * ```typescript
 * // migrations/0005/migrate.pglite.test.ts
 * import { PGlite } from "@electric-sql/pglite";
 * import { createKyselyPGlite, type Unmigrated } from "@tailor-platform/sdk/vitest";
 * import type { Database } from "./db";
 * import { main } from "./migrate";
 *
 * const db = createKyselyPGlite<Unmigrated<Database>>(new PGlite());
 * // create tables matching db.ts, insert rows, then:
 * await db.transaction().execute((trx) => main(trx));
 * ```
 */
export function createKyselyPGlite<DB = Record<string, never>>(
  client: PGliteClient,
  options: CreateKyselyPGliteOptions = {},
): Kysely<DB> {
  const temporal = options.temporal ?? false;
  const { decimal } = options;
  const dialect: Dialect = {
    createAdapter: () => new PGliteAdapter(),
    createDriver: () => new PGliteDriver(client, temporal, decimal, options),
    createIntrospector: (db) => new PostgresIntrospector(db),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  };
  return new Kysely<DB>({ dialect });
}

const REPLICATION_ROLE = "session_replication_role";

interface FixtureScope {
  active: number;
  previous: Promise<string>;
}

const fixtureScopes = new WeakMap<PGliteClient, FixtureScope>();

function setReplicationRole(client: PGliteClient, value: string): Promise<PGliteQueryResult> {
  return client.query("SELECT set_config($1, $2, false)", [REPLICATION_ROLE, value]);
}

async function uncheckRelations(client: PGliteClient): Promise<string> {
  const found = await client.query(`SHOW ${REPLICATION_ROLE}`);
  const previous = (found.rows[0] as Record<string, unknown> | undefined)?.[REPLICATION_ROLE];
  await setReplicationRole(client, "replica");
  return typeof previous === "string" ? previous : "origin";
}

/**
 * Run `prepare` with relations unchecked, so a test can stage rows that predate a relation (for
 * example rows whose parent does not exist, which the migration under test repairs). The setting
 * from before the first call is restored when the last `prepareFixtures` on the client returns or
 * throws, so the script under test still runs against checked relations, and calls that are nested
 * or overlap keep relations unchecked until all of them are done. NOT NULL, UNIQUE, and CHECK
 * constraints stay enforced.
 *
 * **Beta:** This API may change in future releases.
 * @param client - The PGlite instance the rows are written to
 * @param prepare - Writes the rows, for example with the Kysely instance of the same client
 * @returns Whatever `prepare` returns
 * @example
 * ```typescript
 * await prepareFixtures(pglite, async () => {
 *   await db.insertInto("Order").values([{ ownerID: crypto.randomUUID() }]).execute();
 * });
 * await db.transaction().execute((trx) => main(trx));
 * ```
 */
export async function prepareFixtures<T>(
  client: PGliteClient,
  prepare: () => Promise<T>,
): Promise<T> {
  const scope = fixtureScopes.get(client) ?? { active: 0, previous: uncheckRelations(client) };
  scope.active += 1;
  fixtureScopes.set(client, scope);
  let previous: string | undefined;
  try {
    previous = await scope.previous;
    return await prepare();
  } finally {
    scope.active -= 1;
    if (scope.active === 0) {
      fixtureScopes.delete(client);
      if (previous !== undefined) await setReplicationRole(client, previous);
    }
  }
}
