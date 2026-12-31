---
description: "Test SDK applications with Vitest: unit-test resolvers, workflow jobs, and executors with platform API mocks, and run end-to-end tests against a deployed workspace."
---

# Testing Guide

Tailor Platform SDK applications are tested with [Vitest](https://vitest.dev/) at two layers:

| Layer      | What it exercises                                    | Deployment required |
| ---------- | ---------------------------------------------------- | ------------------- |
| Unit tests | Resolver / workflow job / executor TypeScript source | No                  |
| E2E tests  | Deployed GraphQL API, TailorDB, and workflows        | Yes                 |

Lean on unit tests for the day-to-day feedback loop — they run fast and exercise business logic against real SDK types with no deployment in the loop. Reach for E2E tests to confirm integration against a live platform, where mocked globals can drift from the real GraphQL, TailorDB, and workflow runtime.

Unit-test entrypoints exposed by the SDK:

- `resolver.body({ input, caller, invoker, env })` — invoke a resolver
- `workflowJob.body(input, { env, invoker })` — invoke a workflow job body directly
- `workflowJob.start(input)` — chain a workflow job through the workflow runtime
- `runWorkflowLocally(workflow, args)` (Beta) — run a workflow chain locally with real job bodies
- `executor.operation.body({ ...args, invoker })` — invoke a function-kind executor

For anonymous direct calls:

- Pass `null` for anonymous `caller` / `invoker` context in direct unit tests.

Platform API mocks under `@tailor-platform/sdk/vitest` (Beta), for use with the [`tailor-runtime` Vitest environment](#runtime-environment-emulation-beta) below:

- `mockTailordb` — TailorDB query stubs and call recording
- `mockTailordbWithPGlite` — TailorDB backed by a real in-memory Postgres (PGlite)
- `mockWorkflow` — `tailor.workflow` job / wait / resolve mocks
- `mockSandbox` — in-memory `tailor.sandbox` with a scriptable command handler
- `runWorkflowLocally` — local full-chain workflow runner
- `mockSecretmanager`, `mockAuthconnection`, `mockIdp`, `mockFile`, `mockIconv`, `mockAigateway`, `mockLogger` — corresponding platform API mocks

For tighter alignment with the production runtime — Node.js module blocking, Web-only globals, and platform API mocks — pair the resolver helpers with the [`tailor-runtime` Vitest environment](#runtime-environment-emulation-beta) below.

Three starter templates demonstrate the patterns below in a working project:

- `npm create @tailor-platform/sdk -- --template resolver <name>` — resolvers, TailorDB mocking, and DI
- `npm create @tailor-platform/sdk -- --template executor <name>` — executors with extracted DB helpers
- `npm create @tailor-platform/sdk -- --template workflow <name>` — workflow jobs, wait points, and an E2E suite

## Runtime Environment Emulation (Beta)

The Tailor Platform function runtime only provides Web Standard APIs, such as `fetch`, `setTimeout`, `AbortSignal`, `crypto`, `URL`, and `TextEncoder`. Node.js built-in modules like `node:crypto` and globals like `Buffer` are not available. The `tailor-runtime` Vitest environment catches these incompatibilities locally before deployment.

### Setup

```typescript
import { tailorRuntime } from "@tailor-platform/sdk/vitest";
// vitest.config.ts
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [tailorRuntime()],
  test: {
    environment: "tailor-runtime",
  },
});
```

`tailorRuntime()` provides:

1. **Node.js module blocking** — `import { randomBytes } from "node:crypto"` in production code throws an error with a suggestion for the Web Standard API alternative (`globalThis.crypto`). Test files (`*.test.ts`, `*.spec.ts`) are exempt.
2. **Node.js globals removal** — `Buffer`, `global`, `setImmediate`, and others read as `undefined`, so `Buffer.from(...)` throws a `TypeError`. A bare read such as `if (Buffer)` does not throw in a test; the build of a resolver, executor, workflow job, or auth before-login hook [rejects it](./configuration.md#node-only-globals). A few globals that the platform does not have, such as `performance` and `WebSocket`, stay, so code that uses one can pass a test and throw after a deploy.
3. **Platform API mocks** — the platform error classes (`TailorErrors`, `TailorDBFileError`) and `tailor.context` are always available. The other namespaces (`tailordb.Client`, `tailor.workflow`, `tailor.secretmanager`, …) are mocked when you acquire the corresponding `mockX()` — see below.

### Acquiring mocks with `using`

Each mock controller (`mockTailordb`, `mockTailordbWithPGlite`, `mockWorkflow`, `mockSandbox`, `mockSecretmanager`, `mockAuthconnection`, `mockIdp`, `mockFile`, `mockIconv`, `mockAigateway`, `mockLogger`) is a **factory function**. Acquire it inside a test with a [`using` declaration](https://github.com/tc39/proposal-explicit-resource-management) — its state is reset automatically when the test scope exits, so you no longer need `beforeEach(() => mock.reset())`:

```typescript
import { mockTailordb } from "@tailor-platform/sdk/vitest";

test("...", () => {
  using db = mockTailordb();
  db.onQuery(/SELECT age/).returnsRows([{ age: 30 }]);
  // …
}); // reset automatically here
```

Runtime operations are exposed as typed Vitest mocks wherever the platform API has a stable operation shape. For example, use `file.download.mockResolvedValue(...)`, `iconv.decode.mockReturnValue(...)`, or `wf.job(myJob).mockResolvedValue(...)`, then assert with native Vitest matchers. Service-specific helpers cover stateful fixtures and query matching.

Every controller provides two lifecycle methods when manual reuse is useful:

- `clear()` removes call history but preserves configured behavior.
- `reset()` removes call history and configured behavior, restoring the controller's default behavior.

> **Requirements:** `using` requires TypeScript ≥ 5.2 and a runtime that provides `Symbol.dispose` (Node ≥ 20.4 — the SDK already targets Node ≥ 22, and Vitest's transformer downlevels the syntax for you).
>
> **Acquire what you use:** a namespace is only mocked while you hold it with `using`, so code under test that calls a platform API (e.g. `tailor.workflow`, `tailordb.Client`) must run inside a test that has acquired the matching `mockX()`. The error classes and `tailor.context` are always present.
>
> **Seeded secrets survive:** secrets seeded from `tailor.config.ts` stay available across tests; per-test fixtures passed to `mockSecretmanager({ secrets: ... })` apply only within that test.

### TailorDB Mock

Acquire `mockTailordb()` to install the mock `tailordb.Client`, configure responses, and assert on executed queries:

```typescript
import { mockTailordb } from "@tailor-platform/sdk/vitest";

test("resolver queries the database", async () => {
  using db = mockTailordb();
  // Use an explicit queue when transaction order is part of the test.
  db.enqueueRows(
    [], // BEGIN (empty result)
    [{ age: 30 }], // SELECT (one row)
    [], // COMMIT
  );

  const result = await resolver.body({
    input: { email: "test@example.com" },
    caller: null,
    invoker: null,
    env: {},
  });

  expect(result).toEqual({ oldAge: 30, newAge: 31 });
  expect(db.executedQueries).toHaveLength(3);
  expect(db.createdClients).toMatchObject([{ namespace: "tailordb" }]);
});
```

Match queries by SQL text, a regular expression, SQL plus parameters, or a predicate. The most recently registered matcher wins:

```typescript
test("content-based mock", async () => {
  using db = mockTailordb();
  db.onQuery({ sql: /FROM users/i, params: ["1"] }).returnsRows([{ id: "1", name: "test" }]);
  db.onQuery(/FROM audit_logs/i)
    .returnsRowsOnce([{ id: "first" }])
    .returnsRows([{ id: "later" }]);

  const result = await resolver.body({
    input: { userId: "1" },
    caller: null,
    invoker: null,
    env: {},
  });

  expect(db.executedQueries[0].query).toContain("SELECT");
});
```

Within one `mockTailordb()` instance, use either `onQuery()` matchers or a direct `queryObject.mockImplementation()` override. A direct override replaces matcher-based behavior, so do not combine the two styles.

`returnsRowsOnce` and `rejectsOnce` configure one-time responses before the persistent `returnsRows` or `rejects` response. `enqueueRows(...rowArrays)` remains available for transaction sequences whose exact call order is under test. The existing `enqueueResult`, `enqueueResults`, and `setQueryResolver` helpers remain supported for compatibility.

Pass `{ onUnhandled: "error" }` to make an unmatched query fail instead of returning an empty result.

Every TailorDB mock (`mockTailordb`, `mockTailordbWithPGlite`, `createKyselyMock`, and `createKyselyPGlite`) throws on a `SELECT`, `INSERT`, `UPDATE`, `DELETE`, or `WITH` statement that uses SQL TailorDB rejects, as the query would fail at runtime: the constructs [TailorDB SQL](./services/tailordb/sql.md#rejected-sql) lists as rejected, such as `SELECT DISTINCT`, `CASE`, or a subquery. The query reaches neither staged responses nor PGlite, and `executedQueries` does not record it. Other SQL TailorDB rejects still passes the mocks.

If TailorDB has since started accepting one of these, pass the name the error gives to the mock's `allow` option, such as `createKyselyMock({ allow: ["scalarParameter"] })`, or a function's name to `allowFunctions`, such as `mockTailordb({ allowFunctions: ["coalesce"] })`. The rest of the check still runs, so SQL that also uses another construct, such as the subquery in a `WITH` query, needs that one allowed too. The option also lets the code under test send that SQL, and the lint rule still reports it.

#### Real SQL execution with PGlite (`mockTailordbWithPGlite`)

Instead of staging responses, back TailorDB with [`@electric-sql/pglite`](https://pglite.dev/) — an in-memory PostgreSQL (install it as a devDependency) — so the queries a resolver, executor, or workflow job issues through `getDB()` execute against real data. `getDB(namespace)` needs no test-side swap: acquire the mock, and each namespace you list resolves to its PGlite instance.

Let `kyselyTypePlugin` generate the `CREATE TABLE` script for you: set `pgliteSchemaPath` next to `distPath`, and `tailor generate` writes a module exporting one script per namespace, derived from the same table definitions as the Kysely types.

```typescript
// tailor.config.ts
kyselyTypePlugin({
  distPath: "./generated/db.ts",
  pgliteSchemaPath: "./generated/db.pglite.ts",
});
```

Run the namespace's script once per PGlite instance, including an instance made with `clone()` or reopened from a `dataDir`. Applying it again to an instance that already has the tables is harmless.

```typescript
import { PGlite } from "@electric-sql/pglite";
import { mockTailordbWithPGlite } from "@tailor-platform/sdk/vitest";
import { afterAll, beforeAll, expect, test } from "vitest";
import { getDB } from "../generated/db";
import { pgliteSchema } from "../generated/db.pglite";
import resolver from "./upsertUsers";

const pglite = new PGlite();

beforeAll(async () => {
  await pglite.exec(pgliteSchema["main-db"]);
});

afterAll(async () => {
  await pglite.close();
});

test("upserts against real rows", async () => {
  using _db = mockTailordbWithPGlite({ namespaces: { "main-db": pglite } });
  const db = getDB("main-db");
  await db
    .insertInto("User")
    .values({ name: "Existing", email: "exists@example.com", age: 40 })
    .execute();

  const result = await resolver.body({
    input: {
      users: [
        { name: "Newcomer", email: "new@example.com", age: 22 },
        { name: "Existing", email: "exists@example.com", age: 41 },
      ],
    },
    caller: null,
    invoker: null,
    env: { appName: "Resolver Template", version: 1 },
  });

  expect(result).toEqual({ created: 1, updated: 1 });
  const rows = await db.selectFrom("User").selectAll().orderBy("email", "asc").execute();
  expect(rows.map((row) => row.age)).toEqual([41, 22]);
});
```

The generated columns follow the Kysely types, not TailorDB's storage: `text` for string and enum fields, `timestamptz` for datetime, `date` and `time` for date and time, `numeric` for decimal, rounded to the configured scale and read back with exactly that many fractional digits, `jsonb` for nested objects (and arrays of them), Postgres arrays for other array fields. `id` is a generated `uuid` primary key, `.unique()` fields, `.unique()` fields inside `db.object()`, and unique `.indexes()` are enforced, so `ON CONFLICT` upserts behave, and `.default()` values become column defaults (`"now"` becomes the current time, to the minute on a time field). `.serial()` fields are assigned by the database from the configured `start`, `maxValue`, and format. Once a namespace's script that creates an `integer` column has run on a PGlite instance, `avg()` over `integer` columns on that instance, hand-written tables included, returns a number, as on the platform; over `smallint` or `bigint` columns, or on an instance that has not run one, it reads back as a numeric string (a `Decimal` with `kyselyTypePlugin({ decimal: true })`). That script also puts `pg_catalog` last on the instance's `search_path`, so a function or type you create in `public` that matches a built-in, such as a `lower(text)` function, takes precedence over the built-in; write `pg_catalog.lower(...)` to call the built-in. Relations are enforced as the platform does: a row that points at a parent that does not exist is rejected with an error containing `violates foreign key constraint`, so create parent rows before their children. This includes relations on array fields and on fields inside nested objects. The reverse holds too: deleting a parent that a row still points at, or changing the key a row points at, is rejected with an error containing `violates foreign key constraint`, so delete child rows before their parents.

What the script cannot reproduce:

- Hooks, validations, and permissions do not run. A required field whose value only its own field-level create hook supplies is created nullable, so inserts that omit it succeed; give it a `.default()` if the test reads it back. A field filled by a table-level hook stays `NOT NULL`, as its Kysely type still requires it on insert.
- `gapless` is not reproduced: the numbers come from a sequence, so an insert that fails still uses up its number.
- A date or datetime inside a nested object reads back as a string from `jsonb`, not a `Date`, or a `Temporal.PlainDate` or `Temporal.Instant` under `kyselyTypePlugin({ temporal: true })`, although the platform returns those types.
- A `.unique()` date, datetime, or time inside a nested object compares the stored text, so two spellings of the same instant (`2026-01-01T00:00:00Z` and `2026-01-01T01:00:00+01:00`) are both accepted, although the platform rejects the second. Use one spelling in tests.
- Decimal results can differ from the platform's, as PGlite returns what PostgreSQL computes. The platform can round a decimal aggregate or arithmetic result to a different number of decimal places, return a decimal value in another form (with a different number of trailing zeros, or in exponent notation), and compute an expression with a decimal literal in the select list (such as `price * 1.1`) as a floating-point number. PGlite rounds the elements of a decimal array to the field's `scale`, while the platform [keeps their extra digits](./services/tailordb/index.md#decimal-fields) on a SQL write. Reading the results as `Decimal` with `kyselyTypePlugin({ decimal: true })` removes the differences in form, but not in rounding or number type. Assert such values with E2E tests against a deployed workspace.
- Vector search is not reproduced: a [`.vector()`](./services/tailordb/index.md#vector-search) field is a plain `text` column and the script creates no `vector_similarity` function, so a query that orders by `vector_similarity(column, value)` fails with `function vector_similarity(text, unknown) does not exist`. Test vector ranking with E2E tests. To run the rest of such code, call `await stubVectorSimilarity(pglite)` from `@tailor-platform/sdk/vitest`, which creates a stand-in `vector_similarity` function on the instance; it returns the same score for every row, so do not assert on the order such a query returns. The mocks throw on `vector_similarity` outside `ORDER BY`, as TailorDB rejects it there, but with the stand-in, PGlite also runs some orderings TailorDB rejects, such as by a string field without `.vector()`, or in a query with `GROUP BY`.
- On a persistent PGlite (`dataDir`), tables created by an earlier run are kept as they were; drop them or start from an empty directory after changing a table definition.

To hand-write DDL instead — for a table not in the schema, or to add a constraint — run your own statements after the script, or without it.

- The PGlite instance is yours: the mock never closes it, so close it in `afterAll`. Reuse one instance across a suite — creating one per test is slow.
- Pass the same instance under several namespaces to drive them against one shared database. Two namespaces with a same-named table cannot share one instance, because the second script leaves the first table as it is.
- Seed through `getDB` itself. When a column type rejects a value that only the test must stage, use `createKyselyPGlite<Unmigrated<...>>(pglite)` instead — see [Testing Migrations Locally](./services/tailordb/migration-testing.md#testing-migrations-locally). This only affects test setup; it cannot supply a `.serial()` value for an insert issued by the code under test.
- With `kyselyTypePlugin({ temporal: true })`, the generated `getDB` reads top-level date, datetime, and time columns back from PGlite as `Temporal.PlainDate`, `Temporal.Instant`, and `Temporal.PlainTime`, as it does on the platform. The `getDB` imported from `@tailor-platform/sdk/plugin/kysely-type/db` does the same; `tailorRuntime({ config })` reads the option from that `tailor.config.ts`; without `config`, it is not read, and the `getDB` returns `Date` and string values. Values inside nested objects stay strings in PGlite (see above); on the platform, nested date/datetime fields are Temporal values while nested time fields remain strings.
- With `kyselyTypePlugin({ decimal: true })`, the generated `getDB` reads numeric columns back from PGlite as `Decimal` values, including aliased and aggregate columns, and accepts `Decimal` as a query parameter, as it does on the platform. A decimal field inside a nested object reads back as a string. Aggregates over integer and float columns are numbers in both, except that `avg()` over an integer column is a number only after a script that creates an `integer` column has run on the instance (see above); `sum()`, `avg()`, `min()`, and arithmetic over a decimal column are `Decimal` in both, though their values can differ (see the list above). The exception is an expression with a decimal literal in the select list, such as `price * 1.1`: it is a `Decimal` in PGlite but can be a number on the platform, so read it with `new Decimal(String(row.v))` to get a `Decimal` in both; its value can still differ. A `Decimal` passed straight to `tailordb.Client#queryObject`, without going through `getDB`, is stored by the mock but rejected by the platform. Use `getDB`, which sends it as text.
- Transactions on a shared instance are serialized: while one is open, queries from other `getDB` instances wait. Do not use `test.concurrent` with a shared instance, and do not query the same instance through a second `getDB` from inside a transaction — that waits on itself.
- PGlite runs full PostgreSQL while TailorDB supports a subset of it. The mock throws on the SQL listed under [TailorDB Mock](#tailordb-mock), but other SQL TailorDB rejects still runs, and TailorDB hooks, validations, and permissions do not run here — a test passing on PGlite can still behave differently on the platform. When SQL that only the test runs, such as a check on the rows the code wrote, uses a construct the mock rejects, run it on the PGlite instance itself, which the mock does not check. For a Kysely query, compile it first: `const { sql, parameters } = query.compile(); await pglite.query(sql, [...parameters]);`. An expression in `RETURNING`, such as `eb("qty", "*", eb.lit(2))`, returns its value on PGlite but `NULL` on TailorDB, so return the column and compute in the function. Keep [`mockTailordb`](#tailordb-mock) or [`createKyselyMock`](#kysely-layer-mock-createkyselymock-beta) tests for query shape and error paths, and E2E tests for platform behavior.

### Workflow Mock

Workflow job `.start()` calls use the platform workflow runtime. Acquire `mockWorkflow()` when you want to provide start responses with `setJobHandler` / `enqueueResult` or assert on `startedJobs`. If no response is configured, the mock throws so missing job mocks fail loudly. Use `job(definition)` or `workflow(definition)` to get a stable, fully typed Vitest mock for one definition:

```typescript
import { mockWorkflow } from "@tailor-platform/sdk/vitest";
import { processPayment, validateOrder } from "./jobs";

test("workflow starts jobs", async () => {
  using wf = mockWorkflow();
  const validate = wf.job(validateOrder);
  const payment = wf.job(processPayment);
  validate.mockResolvedValue({ valid: true });
  payment.mockResolvedValue({ txnId: "txn-1" });

  const result = await main({ input: { orderId: "o-1" } });

  expect(validate).toHaveBeenCalledWith({ orderId: "o-1" });
  expect(payment).toHaveBeenCalledWith({ orderId: "o-1" });
});
```

Unconfigured definition mocks continue to run their real implementations. The lower-level `execJobFunction`, `startWorkflow`, `resumeWorkflowExecution`, `wait`, and `resolve` mocks and the existing `setJobHandler`, `enqueueResult`, `enqueueResults`, and call-record helpers remain available.

Use `waitPoint(definition)` for typed wait-point control:

```typescript
using wf = mockWorkflow();
const approvalMock = wf.waitPoint(approvalWaitPoint);

approvalMock.wait.mockResolvedValue({ approved: true });
await approvalWaitPoint.wait({ message: "Please approve" });

expect(approvalMock.wait).toHaveBeenCalledWith({ message: "Please approve" });
```

For a wait point whose key contains `$params`, use `waitPointWith(definition, params)` to control one param binding at a time. Calls made with any other binding fall through to the platform mock:

```typescript
using wf = mockWorkflow();
const lineOne = wf.waitPointWith(lineApproval, { lineId: "line-1" });

lineOne.wait.mockResolvedValue({ approved: true });
await lineApproval.with({ lineId: "line-1" }).wait({ message: "Please approve" });

expect(lineOne.wait).toHaveBeenCalledWith({ message: "Please approve" });
```

Use `wf.setEnv(...)` when locally-run workflow job bodies need configuration values. Per-run `runWorkflowLocally(..., { env })` options take precedence over the mock's env.

### Sandbox Mock

`mockSandbox()` keeps sandboxes, their files under `/workspace` and their executions in memory. Every command returns exit code 0 with no output unless you set a handler with `onExec`.

```typescript
import { mockSandbox } from "@tailor-platform/sdk/vitest";

test("runs a command in a sandbox", async () => {
  using sb = mockSandbox();
  sb.onExec((argv) => ({ stdout: `ran ${argv.join(" ")}\n`, exitCode: 0 }));

  const box = await tailor.sandbox.create({ template: "universal" });
  await box.writeFile("/workspace/run.sh", "echo 1");
  const result = await box.exec(["sh", "/workspace/run.sh"]);

  expect(result.stdout).toBe("ran sh /workspace/run.sh\n");
  expect(sb.executions.map((e) => e.argv)).toEqual([["sh", "/workspace/run.sh"]]);
  expect(sb.files(box.id).has("/workspace/run.sh")).toBe(true);
});
```

As on the Platform, `start` returns while the execution is `RUNNING`. `wait()`, `output()` and `exec` wait until the handler finishes, and `cancel()` marks a running execution `CANCELED`. To test a running execution, return a promise from the handler and resolve it when the test is ready. If the handler throws, `exec`, `wait()` and `output()` reject with its error.

`sb.sandboxes`, `sb.executions` and `sb.files(id)` show the current state. `create`, `getOrCreate`, `get` and `getByName` are `vi.fn`s.

The mock does not model holds, so it never raises `ABORTED`, and sandboxes stay `RUNNING` until destroyed. `listFiles` and `deleteFile` reject with `UNIMPLEMENTED`, as on the Platform.

### SecretManager Mock

```typescript
import { mockSecretmanager } from "@tailor-platform/sdk/vitest";

test("reads secrets from vault", async () => {
  using sm = mockSecretmanager({
    secrets: { "my-vault": { "api-key": "sk-123" } },
  });
  sm.setSecret("my-vault", "api-key", "override");
  sm.mergeSecrets("my-vault", { "db-password": "secret" });

  const key = await tailor.secretmanager.getSecret("my-vault", "api-key");
  expect(key).toBe("override");
  expect(sm.calls).toEqual([{ method: "getSecret", vault: "my-vault", name: "api-key" }]);
});
```

As on the Platform, reading a vault the mock does not have rejects with a `vault not found: <vault>` error, while a missing secret in an existing vault resolves to `undefined`. Seed every vault your code reads that is not [loaded from config](#loading-secrets-from-config), and seed an empty vault (`{ "my-vault": {} }`) to test a missing secret. `setSecrets()` replaces and `reset()` clears every vault, including config-loaded ones, so use `setSecret()` or `mergeSecrets()` to add values while keeping them.

### AuthConnection Mock

```typescript
import { mockAuthconnection } from "@tailor-platform/sdk/vitest";

test("returns configured token", async () => {
  using ac = mockAuthconnection({
    tokens: { google: { access_token: "ya29.xxx" } },
    onUnhandled: "error",
  });
  ac.setToken("google", { access_token: "replacement" });

  const token = await tailor.authconnection.getConnectionToken("google");
  expect(token.access_token).toBe("replacement");
});
```

By default, an unconfigured connection returns `{ access_token: "mock-token" }`. Pass `onUnhandled: "error"` to fail instead.

### IDP Mock

```typescript
import { mockIdp } from "@tailor-platform/sdk/vitest";

test("namespace-specific mock", async () => {
  using idp = mockIdp({ onUnhandled: "error" });
  const customerIdp = idp.namespace("my-ns");
  customerIdp.user.mockResolvedValue({
    id: "u-1",
    name: "alice",
    disabled: false,
    mfaEnrolled: false,
    mfaFactorIds: [],
    passwordUpdatedAt: null,
  });

  const client = new tailor.idp.Client({ namespace: "my-ns" });
  const user = await client.user("u-1");
  expect(user.name).toBe("alice");
  expect(customerIdp.user).toHaveBeenCalledWith("u-1");
});
```

Each namespace exposes typed mocks for `users`, `user`, `userByName`, `createUser`, `updateUser`, `deleteUser`, `sendPasswordResetEmail`, and `unenrollMfa`. The existing resolver, queue, and aggregate `calls` APIs remain supported.

To test code that creates, finds, and changes users, pass `onUnhandled: "memory"`. The mock then keeps users in memory and answers from them every call without a configured result. `idp.stored(namespace)` returns the users of a namespace as a `Map` by user ID: put users in before the code runs, and read them after it.

```typescript
import { mockIdp } from "@tailor-platform/sdk/vitest";

test("disables a user", async () => {
  using idp = mockIdp({ onUnhandled: "memory" });
  const users = idp.stored("my-ns");
  users.set("u-1", { name: "alice@example.com", password: "secret-1" });

  const client = new tailor.idp.Client({ namespace: "my-ns" });
  const user = await client.userByName("alice@example.com");
  await client.updateUser({ id: user.id, disabled: true });

  expect(users.get("u-1")).toMatchObject({ name: "alice@example.com", disabled: true });
});
```

As on the Platform, a call for an unknown user fails with `permission denied`, a name can belong to one user only, and names that differ only in case are different names. Without a `query`, `users()` lists users in the order of their IDs, which is not the order you created them in; with one, it follows the order of the query and leaves out unknown users.

These calls fail as on the Platform too:

- `users()` with a `query` and an `after` other than the `nextPageToken` of a list with a `query`, such as a user ID
- `users()` with more than 100 `ids` and `names` in total, repeated ones included
- `updateUser` with both `password` and `clearPassword: true`
- `unenrollMfa` with a factor the user does not have

The mock does not know your configuration, so it does not check permissions, whether the namespace exists, whether the IdP accepts a name or a password, or whether it can send a password reset email: `sendPasswordResetEmail` returns `true` for every user it keeps. It also accepts an `updateUser` that passes nothing to change, such as `{ id }` alone, which the Platform refuses.

### File Mock

```typescript
import { mockFile } from "@tailor-platform/sdk/vitest";

test("mock file download", async () => {
  using file = mockFile({ onUnhandled: "error" });
  file.download.mockResolvedValue({
    data: new Uint8Array([1, 2, 3]),
    metadata: { contentType: "image/png", fileSize: 3, sha256sum: "abc", lastUploadedAt: "" },
  });

  const result = await tailordb.file.download("ns", "Doc", "attachment", "r-1");
  expect(result.data).toEqual(new Uint8Array([1, 2, 3]));
  expect(file.download).toHaveBeenCalledWith("ns", "Doc", "attachment", "r-1");
});
```

All File operations are typed Vitest mocks: `upload`, `download`, `downloadAsBase64`, `delete`, `getMetadata`, `downloadStream`, and `uploadStream`. Use native methods such as `mockResolvedValueOnce` and `mockRejectedValueOnce` to model success and failure. The existing resolver, queue, and aggregate `calls` APIs remain supported.

For `downloadStream`, configure a `FileDownloadStreamResponse` object with a `ReadableStream` body and metadata:

```typescript
test("mock file download stream", async () => {
  using file = mockFile();
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3]));
      controller.close();
    },
  });
  file.downloadStream.mockResolvedValue({
    body,
    metadata: { contentType: "image/png", fileSize: 3, sha256sum: "abc", lastUploadedAt: "" },
  });

  const result = await tailordb.file.downloadStream("ns", "Doc", "attachment", "r-1");
  expect(result.metadata.fileSize).toBe(3);
});
```

To test code that stores, copies, or deletes files, pass `onUnhandled: "memory"`. The mock then keeps files in memory and answers from them every call without a configured result. `file.stored(namespace, tableName, fieldName)` returns the files of a field as a `Map` by record ID: put files in before the code runs, and read them after it.

```typescript
import { mockFile } from "@tailor-platform/sdk/vitest";

test("copies a file with its content type", async () => {
  using file = mockFile({ onUnhandled: "memory" });
  const files = file.stored("ns", "Doc", "attachment");
  files.set("r-1", { data: new Uint8Array([1, 2, 3]), contentType: "image/png" });

  const { body, metadata } = await tailordb.file.downloadStream("ns", "Doc", "attachment", "r-1");
  await tailordb.file.uploadStream("ns", "Doc", "attachment", "r-2", body, {
    contentType: metadata.contentType,
  });

  expect(files.get("r-2")).toMatchObject({
    data: new Uint8Array([1, 2, 3]),
    contentType: "image/png",
  });
});
```

As on the Platform:

- For a record without a file, `getMetadata` returns a `fileSize` of 0 and an empty `contentType`, the downloads fail, and `delete` succeeds.
- `download` and `downloadAsBase64` fail with the code `FILE_TOO_LARGE` for a file over 10 MB (10,485,760 bytes). `downloadStream` has no such limit, and sends a large file in several chunks.
- `uploadStream` fails with the code `STREAM_ERROR` for more than 100 MB (104,857,600 bytes), and the file that was there stays.
- A file uploaded with neither a `contentType` nor an `encoding` that sets one gets `application/octet-stream`, also when it replaces a file that had another type. So does a file uploaded as `application/x-www-form-urlencoded`, or as one of a few generic types, such as `binary`, `file`, or `data`.
- When the source of `uploadStream` fails partway, the call fails, but the bytes sent before the failure have replaced the file.

The mock does not know your data or schema, so it does not check whether the record exists and is committed, permissions, or whether the namespace, table, and field exist. It accepts any record ID, while the Platform accepts only UUIDs, and it stores an empty file, which the Platform refuses. It does not know the memory limit of a function either, which an `upload` of a large file can reach on the Platform.

### Iconv Mock

```typescript
import { mockIconv } from "@tailor-platform/sdk/vitest";

test("mock encoding conversion", () => {
  using iconv = mockIconv();
  iconv.decode.mockReturnValue("decoded-text");

  const result = tailor.iconv.decode(new Uint8Array([0x48, 0x69]), "UTF-8");
  expect(result).toBe("decoded-text");
  expect(iconv.calls).toMatchObject([{ method: "decode" }]);
});
```

`convert`, `convertBuffer`, `decode`, `encode`, and `encodings` are all typed Vitest mocks. Pass `{ onUnhandled: "error" }` to fail calls without a configured implementation. The existing resolver and aggregate `calls` APIs remain supported.

### AI Gateway Mock

```typescript
import { mockAigateway } from "@tailor-platform/sdk/vitest";

test("resolves an AI Gateway URL", async () => {
  using aigateway = mockAigateway({
    urls: { "my-aigateway": "https://my-aigateway.example.com" },
  });
  aigateway.setUrl("my-aigateway", "https://replacement.example.com");

  const { url } = await tailor.aigateway.get("my-aigateway");
  expect(url).toBe("https://replacement.example.com");
  expect(aigateway.calls).toEqual([{ name: "my-aigateway" }]);
});
```

Calling `get` for a name that has not been registered throws. `setUrls` remains available when replacing the complete URL fixture.

### Logger Mock

Each method is a `vi.fn`, so assert on it directly. `calls` returns the emitted `debug`/`info`/`warn`/`error` entries in order.

```typescript
import { mockLogger } from "@tailor-platform/sdk/vitest";

test("logs the processed order", () => {
  using logger = mockLogger();

  tailor.logger.info("order processed", { orderId: "o-1" });

  expect(logger.info).toHaveBeenCalledWith("order processed", { orderId: "o-1" });
  expect(logger.calls).toEqual([
    { severity: "info", message: "order processed", attributes: { orderId: "o-1" } },
  ]);
});
```

Without an explicit `mockLogger()`, `tailor.logger.*` calls are no-ops in the `tailor-runtime` environment (they neither throw nor record).

### Loading Secrets from Config

Pass a config path to load `defineSecretManager()` values into the mock:

```typescript
export default defineConfig({
  plugins: [tailorRuntime({ config: "./tailor.config.ts" })],
  test: { environment: "tailor-runtime" },
});
```

This makes `tailor.secretmanager.getSecret("vault", "key")` return the values defined in your config. You can still override with `mockSecretmanager({ secrets: ... })` in individual tests: a per-test overlay applies only within that test, and the config-loaded secrets remain available to every other test. If the config fails to load, no vault is loaded, so reading one rejects with `vault not found`.

The same `config` option applies the config's [`defaultDateRepresentation`](./configuration.md#application-settings) to tests: with `"temporal"`, `t.date()`, `t.datetime()`, and `t.time()` fields that omit `as` parse to Temporal values in test files and in the modules they import, as they do in deployed functions, and with `"date"` they parse to `Date` values. [`defaultDecimalRepresentation: "decimal"`](./configuration.md#application-settings) applies the same way to `t.decimal()` fields. The config is read once when Vitest starts, in the Vitest process itself rather than under the `tailor-runtime` restrictions, so restart Vitest after changing the setting. A config file that is missing or does not parse fails the run, as does a `defaultDateRepresentation` other than `"temporal"` or `"date"` or a `defaultDecimalRepresentation` other than `"decimal"`. A config that throws while loading, for example on an environment variable only the deploy environment sets, prints a warning and keeps string values for that run, as the secrets loader already tolerates; the warning notes that tests then disagree with `tailor.d.ts` if the config sets `defaultDateRepresentation` to `"temporal"` or `"date"`, or `defaultDecimalRepresentation` to `"decimal"`. Tests that call `resolver.body()` directly bypass the SDK's input conversion and must pass values in the representation the body expects. To apply a representation in a test file regardless of the config, for example in a plain Vitest setup or for a [migration test](./services/tailordb/migration-testing.md#testing-migrations-locally) pinned to the value it was generated under, call `applyDateRepresentation` from `@tailor-platform/sdk/vitest` with `"temporal"`, `"date"`, or `"string"` (the representation of a project that leaves the setting unset); it returns a function that restores the previous representation. The helper only selects the representation: parsing such a field needs `Temporal`, which the `tailor-runtime` environment installs when Node.js lacks it, so outside that environment the test must provide a Temporal implementation itself.

### Per-Project Configuration

To keep other tests, such as E2E tests or those of scripts, in the default Node.js environment, put `tailorRuntime()` in the project of the unit tests:

```typescript
export default defineConfig({
  test: {
    projects: [
      {
        plugins: [tailorRuntime()],
        test: {
          name: "unit",
          environment: "tailor-runtime",
          include: ["src/**/*.test.ts"],
        },
      },
      {
        test: {
          name: "e2e",
          include: ["e2e/**/*.test.ts"],
          globalSetup: "e2e/globalSetup.ts",
        },
      },
    ],
  },
});
```

Give each project with `environment: "tailor-runtime"` its own `tailorRuntime()`: without the plugin, its tests do not start.

At the root of the config, the plugin applies to every project instead: Node.js module blocking then also refuses the `node:*` imports of files that the tests of the other projects import, such as a script or a helper beside the app. That is so on Vitest 5; on Vitest 4, a project gets the root's plugins only with `extends: true`.

### Temporal

The `tailor-runtime` environment supplies `Temporal` when Node.js does not provide it, including non-ISO calendars. An existing native implementation is preserved. No `test.execArgv` flags or separate polyfill setup are needed, and the environment restores the original global on teardown.

Use the SDK import for both values and types without changing your TypeScript `lib` settings:

```typescript
import { Temporal } from "@tailor-platform/sdk/runtime";

test("adds one day", () => {
  const day: Temporal.PlainDate = Temporal.PlainDate.from("2026-09-07");
  expect(day.add({ days: 1 }).toString()).toBe("2026-09-08");
});
```

The polyfill is loaded by the test environment only. Deployed functions use the Platform's native Temporal.

### Known Limitations

- **`process` and `require`** are not removed or blocked. Vitest's internal runner depends on them extensively. On the real platform runtime, they do not exist.

## Unit Tests

Unit tests call `.body()` (or `.start()`) directly on a resolver, workflow job, or executor and stub any platform-provided globals they touch.

### Testing Resolvers

#### Simple resolver

For pure logic with no external dependencies, invoke `.body()` directly:

```typescript
import { describe, expect, test } from "vitest";
import resolver from "../src/resolver/add";

describe("add resolver", () => {
  test("adds two numbers", async () => {
    const result = await resolver.body({
      input: { left: 1, right: 2 },
      caller: null,
      invoker: null,
      env: {},
    });
    expect(result).toBe(3);
  });
});
```

`.body()` does not run the input's `.validate()` functions. Test those through the field, here `age` of the [Input Validation](./services/resolver.md#input-validation) example: `resolver.input?.age.parse({ value: -1, data: {}, invoker: null })` returns the errors as `issues`, which is `undefined` when the value passes.

**Use when:** calculations, data transformations, anything that does not hit the database.

#### Mocking the TailorDB client

Stub the global `tailordb.Client` and queue raw query results in order. Best for resolvers that issue a short, predictable query sequence:

> If you are running with the [`tailor-runtime` Vitest environment](#runtime-environment-emulation-beta), acquire `using db = mockTailordb()` to install and drive the mock `tailordb.Client` instead of `vi.stubGlobal()`.

> The example below uses `aroundAll` / `aroundEach`, which require Vitest ≥ 4.1.

```typescript
import { aroundAll, aroundEach, describe, expect, test, vi } from "vitest";
import resolver from "../src/resolver/incrementUserAge";

describe("incrementUserAge resolver", () => {
  const mockQueryObject = vi.fn();

  aroundAll(async (runSuite) => {
    vi.stubGlobal("tailordb", {
      Client: vi.fn(
        class {
          connect = vi.fn();
          end = vi.fn();
          queryObject = mockQueryObject;
        },
      ),
    });
    await runSuite();
    vi.unstubAllGlobals();
  });
  aroundEach(async (runTest) => {
    await runTest();
    mockQueryObject.mockReset();
  });

  test("increments age inside a transaction", async () => {
    // BEGIN → SELECT → UPDATE → COMMIT
    mockQueryObject.mockResolvedValueOnce({ fields: [] });
    mockQueryObject.mockResolvedValueOnce({ rows: [{ age: 30 }], fields: [] });
    mockQueryObject.mockResolvedValueOnce({ fields: [] });
    mockQueryObject.mockResolvedValueOnce({ fields: [] });

    const result = await resolver.body({
      input: { email: "test@example.com" },
      caller: null,
      invoker: null,
      env: {},
    });

    expect(result).toEqual({ oldAge: 30, newAge: 31 });
    expect(mockQueryObject).toHaveBeenCalledTimes(4);
  });
});
```

**Use when:** the business logic runs a few fixed queries and you want to assert the exact call sequence.

#### Extracting DB operations (dependency injection)

Once the logic gets more involved, mocking raw SQL calls becomes brittle. Push database access behind a `DbOperations` interface and test the pure function that uses it:

```typescript
import type { Namespace } from "../generated/db";
// src/resolver/decrementUserAge.ts
import type { Selectable } from "@tailor-platform/sdk/kysely";

export interface DbOperations {
  transaction: <T>(fn: (ops: DbOperations) => Promise<T>) => Promise<T>;
  getUser: (email: string, forUpdate: boolean) => Promise<Selectable<Namespace["main-db"]["User"]>>;
  updateUser: (user: Selectable<Namespace["main-db"]["User"]>) => Promise<void>;
}

export async function decrementUserAge(email: string, db: DbOperations) {
  return await db.transaction(async (ops) => {
    const user = await ops.getUser(email, true);
    const oldAge = user.age;
    const newAge = user.age - 1;
    await ops.updateUser({ ...user, age: newAge });
    return { oldAge, newAge };
  });
}
```

The `resolver` template wires this into `createResolver` by implementing a `createDbOperations` helper (backed by Kysely) and passing it to `decrementUserAge`. See `src/resolver/updateUser.ts` in the template for the full file.

```typescript
// src/resolver/decrementUserAge.test.ts
import { describe, expect, test, vi } from "vitest";
import { type DbOperations, decrementUserAge } from "./decrementUserAge";

describe("decrementUserAge", () => {
  test("decrements age", async () => {
    const db = {
      transaction: vi.fn(async (fn: (ops: DbOperations) => Promise<unknown>) => await fn(db)),
      getUser: vi.fn().mockResolvedValue({ email: "test@example.com", age: 30 }),
      updateUser: vi.fn(),
    } as DbOperations;

    const result = await decrementUserAge("test@example.com", db);

    expect(result).toEqual({ oldAge: 30, newAge: 29 });
    expect(db.getUser).toHaveBeenCalledExactlyOnceWith("test@example.com", true);
    expect(db.updateUser).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ age: 29 }));
  });
});
```

**Use when:** multi-step business logic. The tests survive query rewrites because they assert high-level intent, not SQL shape.

#### Kysely-layer mock (`createKyselyMock`) (Beta)

`createKyselyMock` returns a real Kysely instance whose execution is mocked. Stage the rows each query returns, run your code, then assert what it did — each query's SQL and parameters, how many `selects`/`inserts`/`updates`/`deletes` ran, and the value your code returned. Queries stay fully typed and compile to the same SQL as production. A query that uses SQL TailorDB rejects throws instead, as described under [TailorDB Mock](#tailordb-mock).

Pass `mock.db` to functions that take a Kysely instance. When a resolver or executor calls `getDB()` internally there is no such seam, so spy the generated `getDB` and point it at the mock:

```typescript
import { createKyselyMock } from "@tailor-platform/sdk/vitest";
import { describe, expect, test, vi } from "vitest";
import { getDB, type Namespace } from "../generated/db";
import resolver from "./upsertUsers";

vi.mock("../generated/db", { spy: true });

describe("upsertUsers resolver", () => {
  test("inserts new users and updates existing ones", async () => {
    const mock = createKyselyMock<Namespace["main-db"]>();
    vi.mocked(getDB).mockReturnValue(mock.db);

    mock.setQueryResolver((query) => {
      switch (query.kind) {
        case "SelectQueryNode":
          return query.parameters.includes("exists@example.com") ? [{ id: "user-1" }] : [];
        case "InsertQueryNode":
        case "UpdateQueryNode":
          return { numAffectedRows: 1 };
        default:
          return [];
      }
    });

    const result = await resolver.body({
      input: {
        users: [
          { name: "Newcomer", email: "new@example.com", age: 22 },
          { name: "Existing", email: "exists@example.com", age: 41 },
        ],
      },
      caller: null,
      invoker: null,
      env: { appName: "Resolver Template", version: 1 },
    });

    expect(result).toEqual({ created: 1, updated: 1 });
    expect(mock.selects).toHaveLength(2);
    expect(mock.inserts).toHaveLength(1);
    expect(mock.updates).toHaveLength(1);
  });
});
```

Reach for [`mockTailordb`](#mocking-the-tailordb-client) instead when you want to drive the raw query sequence at the `tailordb.Client` level rather than at the Kysely layer, or [`mockTailordbWithPGlite`](#real-sql-execution-with-pglite-mocktailordbwithpglite) to execute the queries against a real in-memory Postgres.

TailorDB migration scripts (`migrate.ts`) are unit-tested the same way: the generated `db.ts` exports the `Database` interface to type the mock, and `tailor tailordb migration script <N> --with-test` scaffolds a ready-to-fill test. To execute a migration script against real rows in an in-memory Postgres, use `createKyselyPGlite` with `@electric-sql/pglite` and the generated `db.pglite.ts` schema. See [Testing Migrations Locally](./services/tailordb/migration-testing.md#testing-migrations-locally).

#### Resolvers that resume a workflow (Beta)

Resolvers that call `waitPoint.resolve(...)` delegate to `tailor.workflow.resolve` at runtime. With the `tailor-runtime` environment active, use `mockWorkflow().waitPoint(definition)` to invoke the callback with the payload that originally suspended the job:

```typescript
import { mockWorkflow } from "@tailor-platform/sdk/vitest";
import { describe, expect, test } from "vitest";
import { approval } from "../workflow/approval";
import resolver from "./resolveApproval";

describe("resolveApproval resolver", () => {
  test("resolves approval with approved=true", async () => {
    using wf = mockWorkflow();
    const approvalMock = wf.waitPoint(approval);
    approvalMock.setResolvePayload({
      message: "Please approve order order-1",
      orderId: "order-1",
    });

    const result = await resolver.body({
      input: { executionId: "exec-1", approved: true },
      caller: null,
      invoker: null,
      env: {},
    });

    expect(result).toEqual({ resolved: true });
    expect(approvalMock.resolve).toHaveBeenCalledWith("exec-1", expect.any(Function));
  });
});
```

`setResolvePayload` is typed from the wait-point definition. The lower-level `setResolveHandler` and `resolveCalls` APIs remain available when a test must control several wait points together.

#### Resolvers that resume failed workflows (Beta)

Resolvers or executors that call `workflow.resumeWorkflowExecution(executionId)` delegate to `tailor.workflow.resumeWorkflowExecution` at runtime. With the `tailor-runtime` environment active, use `mockWorkflow().setResumeHandler` to control the returned execution ID and inspect `resumeWorkflowExecution.mock.calls`:

```typescript
import { mockWorkflow } from "@tailor-platform/sdk/vitest";
import { describe, expect, test } from "vitest";
import resolver from "./retryFailedWorkflow";

describe("retryFailedWorkflow resolver", () => {
  test("resumes a failed workflow execution", async () => {
    using wf = mockWorkflow();
    wf.setResumeHandler("exec-resumed-123");

    const result = await resolver.body({
      input: { executionId: "exec-failed-456" },
      caller: null,
      invoker: null,
      env: {},
    });

    expect(result).toEqual({ resumedExecutionId: "exec-resumed-123" });
    expect(wf.resumeWorkflowExecution.mock.calls).toEqual([["exec-failed-456"]]);
  });
});
```

`setResumeHandler` accepts a static string (same execution ID for every call) or a function `(executionId) => string` that computes one per call. By default the mock echoes the input `executionId`.

### Testing Executors

Function-kind executors expose their handler as `executor.operation.body(args)`. The shape of `args` is determined by the trigger — for example, `recordCreatedTrigger({ type: user })` produces `{ newRecord }` typed against the table's output, plus runtime fields such as `env`, `actor`, and `invoker`. Call a body that declares no parameters without arguments. GraphQL, webhook, and workflow operation kinds are declarative and don't expose a user-authored body to test.

The `executor` template extracts shared DB access into a helper (`shared.ts`) and tests the helper directly against a mocked `tailordb.Client` (same TailorDB-mocking pattern as the resolver section). Executor handlers themselves stay thin and can be tested by spying on the helper:

```typescript
import { describe, expect, test, vi } from "vitest";
import onUserCreated from "./onUserCreated";
import * as shared from "./shared";

describe("onUserCreated executor", () => {
  test("creates an audit log with the new user's name and email", async () => {
    using createAuditLog = vi.spyOn(shared, "createAuditLog").mockResolvedValue(undefined);

    if (onUserCreated.operation.kind !== "function") {
      throw new Error("expected function operation");
    }
    await onUserCreated.operation.body({
      workspaceId: "workspace-1",
      appNamespace: "app",
      env: {},
      actor: null,
      invoker: null,
      event: "created",
      rawEvent: "tailordb.type_record.created",
      typeName: "User",
      newRecord: {
        id: "user-1",
        name: "Alice",
        email: "alice@example.com",
        role: "ADMIN",
        createdAt: "2025-01-01T00:00:00Z",
        updatedAt: "2025-01-01T00:00:00Z",
      },
    });

    expect(createAuditLog).toHaveBeenCalledExactlyOnceWith({
      action: "USER_CREATED",
      entityType: "User",
      entityId: "user-1",
      message: "Admin user created: Alice (alice@example.com)",
    });
  });
});
```

To exercise the full chain (executor → helper → TailorDB), drop the spy and stub the global `tailordb.Client` instead, exactly as shown for resolvers.

### Testing Workflow Jobs

Workflow jobs expose the same `.body()` entrypoint as resolvers, plus `.start()` for calling them from another job or a test.

#### Simple job

Call `.body()` with the input and a stub `{ env: {}, invoker: null }`:

```typescript
import { describe, expect, test } from "vitest";
import { validateOrder } from "./order-fulfillment";

describe("validateOrder", () => {
  test("accepts a valid order", () => {
    const result = validateOrder.body(
      { orderId: "order-1", amount: 100 },
      { env: {}, invoker: null },
    );
    expect(result).toEqual({ valid: true, orderId: "order-1" });
  });

  test("rejects a non-positive amount", () => {
    expect(() =>
      validateOrder.body({ orderId: "order-1", amount: 0 }, { env: {}, invoker: null }),
    ).toThrow("Order amount must be positive");
  });
});
```

#### Jobs that start other jobs (Beta)

Use `mockWorkflow().job(definition)` to replace dependent jobs with deterministic results:

```typescript
import { mockWorkflow } from "@tailor-platform/sdk/vitest";
import { describe, expect, test } from "vitest";
import { fulfillOrder, processPayment, sendConfirmation, validateOrder } from "./order-fulfillment";

describe("fulfillOrder", () => {
  test("chains validate → pay → confirm", async () => {
    using wf = mockWorkflow();
    const validate = wf.job(validateOrder).mockResolvedValue({
      valid: true,
      orderId: "order-1",
    });
    wf.job(processPayment).mockResolvedValue({
      transactionId: "txn-order-1",
      amount: 100,
      status: "completed",
    });
    wf.job(sendConfirmation).mockResolvedValue({
      orderId: "order-1",
      transactionId: "txn-order-1",
      confirmed: true,
    });

    const result = await fulfillOrder.body(
      { orderId: "order-1", amount: 100 },
      { env: {}, invoker: null },
    );

    expect(validate).toHaveBeenCalledWith({ orderId: "order-1", amount: 100 });
    expect(result).toMatchObject({ confirmed: true, paymentStatus: "completed" });
  });
});
```

**Use when:** you want to isolate the orchestrating job from its dependencies.

#### Jobs that wait on approval (Beta)

`.wait()` calls delegate to `tailor.workflow.wait`. With the `tailor-runtime` environment active, use `mockWorkflow().waitPoint(definition)` to drive each branch with a typed mock:

```typescript
import { mockWorkflow } from "@tailor-platform/sdk/vitest";
import { describe, expect, test } from "vitest";
import { approval, processWithApproval } from "./approval";

describe("processWithApproval", () => {
  test("returns approved status when .wait() resolves positively", async () => {
    using wf = mockWorkflow();
    const approvalMock = wf.waitPoint(approval);
    approvalMock.wait.mockResolvedValue({ approved: true });

    const result = await processWithApproval.body(
      { orderId: "order-1" },
      { env: {}, invoker: null },
    );

    expect(result).toEqual({ orderId: "order-1", status: "approved" });
    expect(approvalMock.wait).toHaveBeenCalledWith({
      message: "Please approve order order-1",
      orderId: "order-1",
    });
  });

  test("returns rejected status when .wait() resolves negatively", async () => {
    using wf = mockWorkflow();
    wf.waitPoint(approval).wait.mockResolvedValue({ approved: false });

    const result = await processWithApproval.body(
      { orderId: "order-2" },
      { env: {}, invoker: null },
    );

    expect(result.status).toBe("rejected");
  });
});
```

The lower-level `setWaitHandler` and `waitCalls` APIs remain available when one handler must cover several wait points.

#### Running a full workflow locally (Beta)

To exercise the full chain with real job bodies, call `runWorkflowLocally(workflow, args)`. Dependent jobs run their real `.body()` functions, and start args/results cross the same JSON boundary as the platform, so a non-serializable payload fails the test exactly as it would in production:

```typescript
import { runWorkflowLocally } from "@tailor-platform/sdk/vitest";
import { describe, expect, test } from "vitest";
import workflow from "./order-fulfillment";

describe("order-fulfillment workflow", () => {
  test("runWorkflowLocally() executes all jobs", async () => {
    const result = await runWorkflowLocally(workflow, { orderId: "order-3", amount: 300 });

    expect(result).toMatchObject({ confirmed: true, paymentStatus: "completed" });
  });
});
```

Acquire `mockWorkflow()` only when you need to override a dependent definition with `wf.job(...)` / `wf.workflow(...)` (the rest still run their real bodies), control the env via `wf.setEnv(...)`, or assert on calls.

Pass `{ env }` as the third argument when job bodies need configuration values during the local run.

If you already acquired `mockWorkflow()`, you can also call `wf.setEnv(...)` to reuse the same env across local workflow runs.

Like the platform runtime, the local runner re-runs the orchestrator body once per `.start()` call (N starts means N+1 passes), so any side effects outside the start results fire on every pass. Keep the body deterministic and move repeatable side effects into the started jobs.

This helper is still a local runner. Use E2E tests when you need to verify deployed workflow scheduling, suspension, or replay behavior.

**Use when:** you want to verify orchestration end to end without the cost of a real deployment.

## End-to-End (E2E) Tests

E2E tests run against a deployed Tailor Platform application. They exercise the full stack — GraphQL, TailorDB, auth, workflows — end to end.

The `workflow` template ships a complete `e2e/` directory (`globalSetup.ts`, `workflow.test.ts`, `resolver.test.ts`) that you can copy.

### Install a GraphQL client

```bash
pnpm add -D graphql-request
```

### Global setup

Resolve the deployed URL and a machine-user token, and expose them to tests via `inject`:

```typescript
// e2e/globalSetup.ts
import { getMachineUserToken, show } from "@tailor-platform/sdk/cli";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext {
    url: string;
    token: string;
  }
}

export async function setup(project: TestProject) {
  const app = await show();
  const tokens = await getMachineUserToken({ name: "admin" });
  project.provide("url", app.url);
  project.provide("token", tokens.accessToken);
}
```

### Resolver E2E test

```typescript
// e2e/resolver.test.ts
import { randomUUID } from "node:crypto";
import { gql, GraphQLClient } from "graphql-request";
import { describe, expect, inject, test } from "vitest";

function createGraphQLClient() {
  return new GraphQLClient(new URL("/query", inject("url")).href, {
    headers: { Authorization: `Bearer ${inject("token")}` },
    errorPolicy: "all",
  });
}

describe("incrementUserAge", () => {
  const client = createGraphQLClient();
  const email = `alice-${randomUUID()}@example.com`;

  test("prepares the user", async () => {
    const res = await client.rawRequest(
      gql`
        mutation ($input: UserCreateInput!) {
          createUser(input: $input) {
            id
          }
        }
      `,
      { input: { name: "alice", email, age: 30 } },
    );
    expect(res.errors).toBeUndefined();
  });

  test("increments the user's age", async () => {
    const res = await client.rawRequest(
      gql`
        mutation ($email: String!) {
          incrementUserAge(email: $email) {
            oldAge
            newAge
          }
        }
      `,
      { email },
    );
    expect(res.errors).toBeUndefined();
    expect(res.data).toEqual({ incrementUserAge: { oldAge: 30, newAge: 31 } });
  });
});
```

### Resolver permission E2E test

Unit tests call `body()` directly, so they never evaluate a resolver's [`permission`](./services/resolver.md#access-requirement-permission). To check who is rejected, call the deployed resolver. This example assumes `incrementUserAge` allows only the `admin` role:

```typescript
// src/resolver/incrementUserAge.ts
permission: [{ conditions: [[{ user: "role" }, "=", "admin"]], permit: true }],
```

Add a machine user without that role to `machineUsers` in `tailor.config.ts`, with any other attributes your app requires:

```typescript
member: { attributes: { role: "member" } },
```

Provide its token from `e2e/globalSetup.ts`, and add `memberToken: string` to `ProvidedContext`:

```typescript
const member = await getMachineUserToken({ name: "member" });
project.provide("memberToken", member.accessToken);
```

A rejected call fails before `body` runs, so the test needs no records:

```typescript
// e2e/resolver-permission.test.ts
import { gql, GraphQLClient } from "graphql-request";
import { describe, expect, inject, test } from "vitest";

async function incrementUserAge(headers: Record<string, string>) {
  const client = new GraphQLClient(new URL("/query", inject("url")).href, {
    headers,
    errorPolicy: "all",
  });
  return client.rawRequest(
    gql`
      mutation ($email: String!) {
        incrementUserAge(email: $email) {
          newAge
        }
      }
    `,
    { email: "nobody@example.com" },
  );
}

describe("incrementUserAge permission", () => {
  test("rejects an anonymous caller", async () => {
    const res = await incrementUserAge({});
    expect(res.errors?.[0]?.message).toContain("access denied");
  });

  test("rejects a caller without the admin role", async () => {
    // An invalid token is treated as anonymous, which would also be rejected.
    expect(inject("memberToken")).toBeDefined();
    const res = await incrementUserAge({ Authorization: `Bearer ${inject("memberToken")}` });
    expect(res.errors?.[0]?.message).toContain("access denied");
  });
});
```

### Workflow E2E test

Use `startWorkflow` from the CLI helpers. It starts the workflow on the deployed platform and returns an `executionId` plus a `wait()` that blocks until the run completes:

```typescript
// e2e/workflow.test.ts
import { randomUUID } from "node:crypto";
import { startWorkflow } from "@tailor-platform/sdk/cli";
import { describe, expect, test } from "vitest";
import userProfileSync from "../src/workflow/sync-profile";

describe("user-profile-sync workflow", () => {
  test("executes end to end", { timeout: 180_000 }, async () => {
    const { executionId, wait } = await startWorkflow({
      workflow: userProfileSync,
      invoker: "admin",
      arg: {
        name: "workflow-test",
        email: `wf-${randomUUID()}@example.com`,
        age: 25,
      },
    });
    console.log(`execution id: ${executionId}`);

    const result = await wait();
    expect(result).toMatchObject({
      workflowName: "user-profile-sync",
      status: "SUCCESS",
    });
  });
});
```

**Use when:** verifying actual deployments, auth flows, schema migrations, and anything that depends on runtime platform behavior you cannot mock.

### Run E2E tests in a preview workflow (Beta)

To run the tests against each pull request's [preview workspace](./github-actions.md#preview-target-per-pull-request-workspace), add a step of your own at the end of the `tailor-preview-deploy` job. The job is already logged in, so pass the step the workspace ID:

```yaml
- run: pnpm exec vitest run --project e2e
  env:
    TAILOR_PLATFORM_WORKSPACE_ID: ${{ steps.tailor-preview-deploy.outputs.workspace-id }}
```

This assumes pnpm, an app at the repository root, and an `e2e` [Vitest project](https://vitest.dev/guide/projects) whose `globalSetup` is the [one above](#global-setup). With another package manager, use its runner; in a monorepo, set `working-directory` on the step to the app's directory, and in a workflow that deploys several apps, also set `TAILOR_CONFIG_PATH` to the config under test. The `workflow` template's `globalSetup.ts` cannot be used for this as is: when `CI` is `true`, it creates a workspace of its own and requires `TAILOR_PLATFORM_WORKSPACE_NAME` and `TAILOR_PLATFORM_WORKSPACE_REGION`.

The step runs after the preview comment is posted, so the comment reports the deployment, not the test result; a failing test fails the job. Re-running `setup` [keeps your step](./github-actions.md#customizing-the-generated-workflow).
