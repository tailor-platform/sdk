---
description: "Look up which SQL TailorDB accepts from functions and migration scripts, what to write instead of the SQL it rejects, and how transactions lock rows and pick an isolation level."
---

# TailorDB SQL

Resolvers, executors, workflow jobs, and migration scripts query TailorDB with SQL, through the Kysely `getDB` (see [Using Kysely for Database Access](../resolver.md#using-kysely-for-database-access)) or a migration script's `trx`. TailorDB accepts the subset of PostgreSQL that [Accepted SQL](#accepted-sql) lists. A query outside it passes type checking and fails when it runs.

The [`no-unsupported-tailordb-sql`](https://github.com/tailor-platform/sdk/tree/main/packages/eslint-plugin-sdk#no-unsupported-tailordb-sql-warning) lint rule reports the SQL that [Rejected SQL](#rejected-sql) lists, and the [TailorDB test mocks](../../testing.md#tailordb-mock) throw on it when a test runs the query. Other SQL outside the subset passes both and fails only on TailorDB.

## Accepted SQL

A statement is `SELECT`, `INSERT`, `UPDATE`, `DELETE`, `BEGIN` (or `START TRANSACTION`), `COMMIT`, or `ROLLBACK`.

- The select list holds columns, `*`, `table.*`, aggregates, and arithmetic (`+`, `-`, `*`, `/`) over columns and literal values, each with an optional alias. `FROM` takes a table with an optional alias; `AS` may be left out.
- `JOIN`, `INNER JOIN`, `LEFT`, `RIGHT`, or `FULL [OUTER] JOIN ... ON`, and `CROSS JOIN` join tables. Give a table joined to itself an alias.
- `WHERE` filters rows, `GROUP BY` groups them by columns, and `HAVING` filters the groups.
- `ORDER BY` takes a column, an alias from the select list, or `vector_similarity(column, value)`, each with `ASC` (the default) or `DESC`. Nulls sort as greater than every other value.
- `LIMIT` and `OFFSET` take a whole number.
- `FOR UPDATE`, `FOR NO KEY UPDATE`, `FOR SHARE`, or `FOR KEY SHARE`, optionally followed by `NOWAIT` or `SKIP LOCKED`, locks the rows read (see [Transactions and Row Locks](#transactions-and-row-locks)).
- The only functions are the aggregates and `vector_similarity`. The aggregates are `count(*)`, and `count`, `sum`, `avg`, `min`, and `max` over a column or over arithmetic on columns and literal values, each with an optional `DISTINCT`. In the select list an aggregate stands alone; a condition such as `HAVING sum("qty" * 2) > 10` can also use it in a comparison or arithmetic. `sum` and `avg` take integer, float, and decimal fields that are not arrays, `min` and `max` also take string, enum, date, time, and datetime fields, and `count` takes any field.
- `vector_similarity(column, value)` ranks rows in `ORDER BY` by how close a [vector field](./index.md#vector-search) is to the value. TailorDB rejects it on a field without `.vector()`, and in a query with `GROUP BY` or an aggregate.
- `INSERT INTO table (columns) VALUES (...), (...)` takes `DEFAULT` for a value, and `INSERT INTO table DEFAULT VALUES` inserts one row of defaults. `ON CONFLICT (column)` names one column, `id` or a `.unique()` field, followed by `DO NOTHING` or `DO UPDATE SET column = value, ...`, where a value may be `EXCLUDED.column`.
- `UPDATE table SET column = value, ...` sets a value, a column, or arithmetic such as `"qty" + 1` or `"qty" * "rate"`, with an optional `WHERE`. `DELETE FROM table` takes an optional `WHERE`.
- `INSERT`, `UPDATE`, and `DELETE` take `RETURNING`. TailorDB returns `NULL` for an expression there, such as `eb("qty", "*", eb.lit(2))`, so return the column and compute in the function.
- Conditions compare columns, values, and aggregates with `=`, `<>` or `!=`, `<`, `<=`, `>`, `>=`, `[NOT] LIKE`, `[NOT] ILIKE`, `~~`, `!~~`, `~~*`, `!~~*`, `~`, `!~`, `~*`, `!~*`, `[NOT] IN (...)`, `[NOT] BETWEEN ... AND ...`, and `IS [NOT] NULL`, combined with `AND`, `OR`, `NOT`, arithmetic, and parentheses.
- `BEGIN` takes `ISOLATION LEVEL` followed by `SERIALIZABLE`, `REPEATABLE READ`, `READ COMMITTED`, or `READ UNCOMMITTED`.

## Rejected SQL

Each item names SQL that TailorDB rejects, the Kysely calls that write it, and what to write instead. The name in parentheses is the one the TailorDB mocks' error gives, for their `allow` option (Beta) once TailorDB accepts the SQL (see [TailorDB Mock](../../testing.md#tailordb-mock)).

- **`SELECT DISTINCT`** (`distinct`): `.distinct()` and `.distinctOn()`. Group by the columns instead: `.groupBy("note")`. `COUNT(DISTINCT ...)` is accepted: `eb.fn.count("note").distinct()`.
- **`ON CONFLICT` on several columns** (`conflict`): `oc.columns()` with more than one column. Name one column, `id` or a `.unique()` field: `oc.column("title")`.
- **`ON CONFLICT` without a target column** (`conflictTarget`): `oc.constraint()`, and `oc.doNothing()` or `oc.doUpdateSet()` with no `oc.column()`, `oc.columns()`, or `oc.expression()` before it. Name the column first: `oc.column("id").doNothing()`.
- **`WITH`** (`with`): `.with()` and `.withRecursive()`. Run each query on its own and combine the rows in the function.
- **`UNION`** (`union`): `.union()` and `.unionAll()`. Run each query on its own and merge the rows in the function.
- **A subquery** (`subquery`): a query built inside another query's call, such as `.where("id", "in", (eb) => eb.selectFrom("Membership").select("userId"))`, or passed to one as a `const`. Join the tables instead, or run the inner query first and pass its values.
- **`NULLS FIRST` and `NULLS LAST`** (`nulls`): `.nullsFirst()` and `.nullsLast()` in `.orderBy()`. Nulls come last in ascending order and first in descending order; for another placement, query the rows with nulls apart from the rest, or sort in the function.
- **Functions other than the aggregates and `vector_similarity`**: `fn("lower", ...)`, `fn.coalesce(...)`, and `.over()`. Compute the value in the function after the query. The mocks' error names the function, for their `allowFunctions` option.
- **`FILTER (WHERE ...)` after an aggregate**: `.filterWhere()` and `.filterWhereRef()`. Run one query per condition. The mocks' error names it the `filter` function. The lint rule reports it in raw SQL only.
- **A parameter in the select list, in `RETURNING`, or in an aggregate's argument** (`scalarParameter`): `eb("qty", "+", 1)` or `eb.val(x)` in `.select()` or `.returning()`, and `eb.fn.sum(eb("qty", "*", 2))` anywhere. A JavaScript value there becomes a parameter. In the select list or an aggregate's argument, pass a whole number through `eb.lit()` instead: `eb("stock", "+", eb.lit(1))`. In `RETURNING`, return the column. Use any other value in the function after the query.
- **An aggregate as part of an expression in the select list** (`aggregateExpression`): `eb(eb.fn.sum("qty"), "/", eb.fn.count("qty"))`. Select each aggregate on its own and compute in the function.
- **`ORDER BY` anything other than a column, an alias from the select list, or `vector_similarity(column, value)`** (`orderBy`): an aggregate or arithmetic in `.orderBy()`. Select it under an alias and order by the alias: `.select((eb) => ["note", eb.fn.countAll().as("count")]).groupBy("note").orderBy("count", "desc")`.
- **`IS` other than `IS NULL` and `IS NOT NULL`** (`isOther`): the `"is distinct from"` and `"is not distinct from"` operators, and `"is"` or `"is not"` with `true` or `false`. Compare with `=` or `<>`, adding `IS NULL` where the column may be null.
- **`vector_similarity` anywhere but `ORDER BY vector_similarity(column, value)`** (`vector`): in `.select()`, with a column (a string or `ref()`) as its second argument, or spelled in upper case. Pass the value through `eb.val()`: `.orderBy((eb) => eb.fn("vector_similarity", ["embedding", eb.val(query)]), "desc")`.
- **`CASE`** (`case`): `eb.case()`. Compute what it would return in the function.
- **`USING`** (`using`): `.using()` on a `deleteFrom()` query, and `JOIN ... USING (...)` in raw SQL. Join with `ON`. To delete rows that match another table, select their `id`s first and delete with `.where("id", "in", ids)`.
- **`FROM` in an `UPDATE`** (`updateFrom`): `.from()` on an `updateTable()` query, and `UPDATE ... FROM` in raw SQL. Select the rows with a join and write them back: with one `.updateTable()` per distinct value, matching its rows with `.where("id", "in", ids)`, or in batches with `.insertInto()` and `.onConflict((oc) => oc.column("id").doUpdateSet(...))`, setting each column to `eb.ref("excluded.<column>")`. An upserted row carries every column a new row needs, and a row deleted after the select is inserted again.
- **A parameter on the left of `IS NULL`, `IN`, `BETWEEN`, `LIKE`, or `~`** (`untypedLeft`): `eb(eb.val(x), "is", null)`, `eb.parens(eb.val(x), "is", null)`, and `eb.between(eb.val(x), ...)`. TailorDB cannot tell the parameter's type there. Test the value in the function and add the condition only when it applies: `.$if(note !== null, (qb) => qb.where("note", "=", note))`.
- **A row value such as `(a, b)`** (`rowValue`): `eb.refTuple()` and `eb.tuple()`, and in raw SQL a parenthesized list beside a comparison operator, or before `IN` or `NOT IN`, such as `("title", "id") > ($1, $2)`. Compare each column with `OR` and `AND`: `eb.or([eb("title", ">", title), eb.and([eb("title", "=", title), eb("id", ">", id)])])`.
- In raw SQL only: **a parenthesized `LIMIT` or `OFFSET`** (`parenthesizedLimit`), so write the number without parentheses; **`AS` and a name followed by `(`** (`asNameParenthesis`), such as the column alias list in `AS "u" (a)`, so alias each column in the select list instead; **a `::` cast** (`cast`), so convert the value in the function; and a quoted name followed by `(`, such as `"count"(id)`, which has no name to allow, so write the aggregate's name unquoted.

## Transactions and Row Locks

Run statements in a transaction with `db.transaction().execute(async (trx) => { ... })`. Add `.forUpdate()` to a query in a transaction to lock the rows it reads until the transaction ends. With `.noWait()` the query fails when another transaction holds a lock on a row, and with `.skipLocked()` it leaves locked rows out:

```typescript
await db.transaction().execute(async (trx) => {
  const product = await trx
    .selectFrom("Product")
    .select(["id", "stock"])
    .where("id", "=", productId)
    .forUpdate()
    .executeTakeFirstOrThrow();
  await trx
    .updateTable("Product")
    .set({ stock: product.stock - quantity })
    .where("id", "=", product.id)
    .execute();
});
```

A transaction that sets no isolation level runs at `read committed`: each statement sees the rows other transactions committed before it started, so two reads of a row in one transaction can return different values. Set the isolation level with `db.transaction().setIsolationLevel("serializable")`. A `repeatable read` or `serializable` transaction fails when it locks or updates a row that another transaction changed after it started, so catch the error and run the transaction again.

Each `getDB()` call opens a connection of its own, which runs one transaction at a time. Start transactions that run at the same time, such as in `Promise.all`, from separate `getDB()` calls: on a shared one, the second fails with `there is already a transaction in progress`. A transaction covers only the queries on its own connection, so pass `trx` to the helpers you call in it. What another `getDB()` call writes meanwhile, in the same or another namespace, is committed on its own, and stays when the transaction rolls back.

Connections close when the function ends, and a workspace limits how many are open at once. Reuse one `getDB()` for work done one after another. In a function that still opens many, call `await db.destroy()` when you are done with each.
