---
description: "Run ad-hoc SQL or GraphQL queries from the tailor CLI, or explore data interactively in the query REPL."
politty:
  index:
    title: "Query Commands"
    description: "Run ad-hoc SQL/GraphQL queries or enter the interactive REPL."
---

{{politty:command:query}}

**Transactions**

TailorDB runs a [subset of SQL](../services/tailordb/sql.md). The SQL statements of one `--query`, `--file`, or `--edit`, or of one input in the REPL, run in order on one connection, so `BEGIN` and `COMMIT` make them one transaction:

```bash
tailor query --engine sql -q "BEGIN; UPDATE \"Item\" SET \"title\" = 'First'; DELETE FROM \"Item\" WHERE \"title\" = 'Old'; COMMIT"
```

A transaction that a statement fails in, or that is still open after the last one, is rolled back. Without `BEGIN`, the statements before a failing one stay applied.

**JSON Output**

With `--json`, SQL rows are in `results` and a GraphQL response is in `result`:

```bash
tailor query --engine sql --json -q 'SELECT "title" FROM "Item" LIMIT 1'
# {"results":[{"title":"First"}],"rowCount":1}
tailor query --engine gql --json -q '{ items(first: 1) { edges { node { title } } } }'
# {"result":{"data":{"items":{"edges":[{"node":{"title":"First"}}]}}}}
```

SQL that writes rows adds `affectedRows`, and several SQL statements print an array with one such object for each. The command exits with 0 when a GraphQL response with status 200 holds errors, so check `result.errors`.
