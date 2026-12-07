import { vi } from "vitest";
import { toQueryFields } from "../pglite-decimal";
import { deserializeTemporalRows, serializeTemporalParams } from "../pglite-temporal";
import { assertTailordbAccepts, type TailordbSqlCheckOptions } from "../tailordb-sql";
import { tailordbRoot, withDispose } from "./shared";
import type { PGliteClient, PGliteQueryResult } from "../pglite-kysely";

/**
 * A query executed through the PGlite-backed TailorDB client.
 *
 * **Beta:** This API may change in future releases.
 */
export interface ExecutedPGliteQuery {
  /** Namespace of the `getDB` call that issued the query. */
  namespace: string;
  /** SQL text with positional (`$1`, `$2`, ...) placeholders. */
  query: string;
  /** Parameter values bound to the placeholders. */
  params: unknown[];
}

/**
 * Options for {@link mockTailordbWithPGlite}.
 *
 * **Beta:** This API may change in future releases.
 */
export interface MockTailordbPGliteOptions extends TailordbSqlCheckOptions {
  /**
   * PGlite instance per `getDB` namespace. A `getDB` call for a namespace
   * missing here throws instead of falling back to another instance. Pass the
   * same instance under several namespaces to share one database between them.
   */
  namespaces: Record<string, PGliteClient>;
}

interface CreatedClient {
  namespace: string;
  ended: boolean;
}

// One transaction at a time per PGlite instance: PGlite is a single Postgres
// session, so statements from another getDB instance would otherwise run
// inside an open transaction.
class TransactionLock {
  #holder: unknown = null;
  #waiters: Array<() => void> = [];

  holds(owner: unknown): boolean {
    return this.#holder === owner;
  }

  async acquire(owner: unknown): Promise<void> {
    while (this.#holder !== null) {
      await new Promise<void>((resolve) => this.#waiters.push(resolve));
    }
    this.#holder = owner;
  }

  release(owner: unknown): void {
    if (this.#holder !== owner) return;
    this.#holder = null;
    this.#waiters.shift()?.();
  }
}

const BEGIN_PATTERN = /^\s*(?:begin|start\s+transaction)\b/i;
// `rollback to savepoint` stays inside the transaction, so it must not
// release the lock.
const END_PATTERN = /^\s*(?:commit\b|rollback\b(?!(?:\s+(?:work|transaction))?\s+to\b))/i;

function toQueryObjectResult(result: PGliteQueryResult, temporal: boolean) {
  return {
    // getDB's Kysely dialect only membership-tests the tag against the DML
    // verbs, so any of the three works when an older PGlite omits it.
    command: result.command ?? (result.affectedRows ? "UPDATE" : "SELECT"),
    rowCount: result.rowCount ?? (result.affectedRows || result.rows.length),
    rows: temporal ? deserializeTemporalRows(result.rows, result.fields) : result.rows,
    fields: toQueryFields(result.fields),
  };
}

/**
 * Acquire a disposable mock that backs the generated `getDB(namespace)` with
 * PGlite, so resolver/executor/workflow code runs unchanged and its queries
 * execute as real SQL on an in-memory Postgres. Restored on dispose; the
 * PGlite instances are borrowed, never closed — close them yourself (e.g. in
 * `afterAll`).
 *
 * **Beta:** This API may change in future releases.
 *
 * Create the tables a test needs up front: run the script `kyselyTypePlugin`
 * writes when `pgliteSchemaPath` is set, or your own `CREATE TABLE`
 * statements matching the generated Kysely types. PGlite runs full PostgreSQL
 * while TailorDB supports a subset of it: a query that uses SQL the
 * `no-unsupported-tailordb-sql` lint rule reports, such as `SELECT DISTINCT`
 * or `CASE`, throws here as it fails on the platform, but other SQL the
 * platform rejects still runs. Run SQL that only the test needs on the PGlite
 * instance itself, which the mock does not check.
 *
 * Transactions on a shared instance are serialized: while one is open,
 * queries from other `getDB` instances on the same PGlite instance wait for
 * it to finish. Do not run such tests with `test.concurrent`, and do not
 * query the same instance through a second `getDB` from inside a transaction
 * — that waits on itself.
 * @param options - PGlite instance registration per namespace, and SQL to let through
 * @returns Disposable TailorDB mock control object
 * @example
 * ```typescript
 * import { PGlite } from "@electric-sql/pglite";
 * import { mockTailordbWithPGlite } from "@tailor-platform/sdk/vitest";
 * import { getDB } from "../generated/tailordb";
 *
 * const pglite = new PGlite();
 * afterAll(() => pglite.close());
 *
 * test("real SQL", async () => {
 *   using _db = mockTailordbWithPGlite({ namespaces: { tailordb: pglite } });
 *   await pglite.query(`CREATE TABLE "User" ("id" uuid PRIMARY KEY, "name" text NOT NULL)`);
 *   await getDB("tailordb").insertInto("User").values({ id: crypto.randomUUID(), name: "a" }).execute();
 * });
 * ```
 */
export function mockTailordbWithPGlite(options: MockTailordbPGliteOptions) {
  const root = tailordbRoot();
  const prevClient = root.Client;

  const executedQueries: ExecutedPGliteQuery[] = [];
  const createdClients: CreatedClient[] = [];
  const locks = new Map<PGliteClient, TransactionLock>();
  const activeTransactions = new Set<CreatedClient>();

  const assertNoOpenTransaction = (method: "clear" | "reset") => {
    if (activeTransactions.size > 0) {
      throw new Error(
        `mockTailordbWithPGlite: ${method}() cannot run while a transaction is open; commit, roll back, or end() its client first`,
      );
    }
  };

  /**
   * Stand in for `tailordb.Client`.
   * @param this - Client being constructed
   * @param config - Client configuration
   * @param config.namespace - TailorDB namespace to connect to
   * @param config.temporal - When `true`, top-level date, datetime, and time columns come back as `Temporal` values
   */
  const defaultClient = function (
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    this: any,
    config?: { namespace?: string; temporal?: boolean },
  ) {
    const namespace = config?.namespace;
    const temporal = config?.temporal ?? false;
    const pglite =
      namespace !== undefined && Object.hasOwn(options.namespaces, namespace)
        ? options.namespaces[namespace]
        : undefined;
    if (namespace === undefined || !pglite) {
      throw new Error(
        `mockTailordbWithPGlite: no PGlite instance registered for namespace "${namespace}"`,
      );
    }
    const lock = locks.get(pglite) ?? new TransactionLock();
    locks.set(pglite, lock);

    const record: CreatedClient = { namespace, ended: false };
    createdClients.push(record);

    const self = this as object;
    const run = async (query: string, params?: unknown[]) => {
      executedQueries.push({ namespace, query, params: params ?? [] });
      return toQueryObjectResult(
        await pglite.query(query, serializeTemporalParams(params ?? [])),
        temporal,
      );
    };

    const throwEnded = (): never => {
      throw new Error("mockTailordbWithPGlite: query after end() on this client");
    };
    // Rechecked after every acquire: end() can resolve while the query is
    // still waiting for the lock.
    const acquire = async () => {
      await lock.acquire(self);
      if (record.ended) {
        lock.release(self);
        throwEnded();
      }
    };

    const queryObject = async (query: string, params?: unknown[]) => {
      if (record.ended) throwEnded();
      assertTailordbAccepts("mockTailordbWithPGlite", query, options);
      if (BEGIN_PATTERN.test(query)) {
        if (lock.holds(self)) {
          throw new Error(
            "mockTailordbWithPGlite: transaction already open on this client — run nested statements on the transaction callback's trx",
          );
        }
        await acquire();
        try {
          const result = await run(query, params);
          activeTransactions.add(record);
          return result;
        } catch (error) {
          lock.release(self);
          throw error;
        }
      }
      if (END_PATTERN.test(query)) {
        if (lock.holds(self)) {
          try {
            return await run(query, params);
          } finally {
            activeTransactions.delete(record);
            lock.release(self);
          }
        }
        // A commit/rollback from a client with no open transaction must not
        // land inside another client's — wait until the instance is free.
        await acquire();
        try {
          return await run(query, params);
        } finally {
          lock.release(self);
        }
      }
      if (lock.holds(self)) {
        return await run(query, params);
      }
      await acquire();
      try {
        return await run(query, params);
      } finally {
        lock.release(self);
      }
    };

    this.connect = async (): Promise<void> => {};
    this.end = async (): Promise<void> => {
      record.ended = true;
      if (lock.holds(self)) {
        try {
          await run("rollback");
        } finally {
          activeTransactions.delete(record);
          lock.release(self);
        }
      }
    };
    this.queryObject = queryObject;
    this.createTransaction = (name: string) => {
      if (!name) {
        throw new Error("Transaction name must be a non-empty string");
      }
      return {
        begin: () => queryObject("begin"),
        commit: () => queryObject("commit"),
        rollback: () => queryObject("rollback"),
        queryObject,
      };
    };
  };
  const Client = vi.fn(defaultClient);

  root.Client = Client;

  const facade = {
    /** The mock `tailordb.Client` constructor (`vi.fn`). */
    Client,

    /**
     * All queries executed on the PGlite instances, in order, with the
     * namespace that issued each.
     * @returns Executed queries array
     */
    get executedQueries(): ExecutedPGliteQuery[] {
      return executedQueries;
    },

    /**
     * All TailorDB clients created, with their namespace and end state.
     * @returns Created clients array
     */
    get createdClients(): CreatedClient[] {
      return createdClients;
    },

    /**
     * Clear recorded queries and clients while keeping the mock installed.
     * Throws if a transaction is open.
     */
    clear(): void {
      assertNoOpenTransaction("clear");
      Client.mockClear();
      executedQueries.length = 0;
      createdClients.length = 0;
    },

    /**
     * Reset recorded state and restore the default client behavior.
     * Throws if a transaction is open.
     */
    reset(): void {
      assertNoOpenTransaction("reset");
      Client.mockReset();
      Client.mockImplementation(defaultClient);
      executedQueries.length = 0;
      createdClients.length = 0;
    },
  };

  return withDispose(facade, () => {
    root.Client = prevClient;
  });
}
