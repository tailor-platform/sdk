---
description: "Run ad-hoc SQL or GraphQL queries from the tailor CLI, or explore data interactively in the query REPL."
---

## query

Run SQL/GraphQL query.

**Usage**

```
tailor query [options]
```

**Options**

| Option                          | Alias | Description                                                                                                                                      | Required | Default | Env                                 |
| ------------------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------ | -------- | ------- | ----------------------------------- |
| `--workspace-id <WORKSPACE_ID>` | `-w`  | Workspace ID                                                                                                                                     | No       | -       | `TAILOR_PLATFORM_WORKSPACE_ID`      |
| `--profile <PROFILE>`           | `-p`  | Workspace profile                                                                                                                                | No       | -       | `TAILOR_PLATFORM_PROFILE`           |
| `--config <CONFIG>`             | `-c`  | Path to Tailor config file (default: the nearest tailor.config.ts in the current or a parent directory)                                          | No       | -       | `TAILOR_CONFIG_PATH`                |
| `--engine <ENGINE>`             | -     | Query engine (sql or gql)                                                                                                                        | Yes      | -       | -                                   |
| `--query <QUERY>`               | `-q`  | Query string to execute directly; omit to start REPL mode                                                                                        | No       | -       | -                                   |
| `--file <FILE>`                 | `-f`  | Read query string from file; omit to start REPL mode                                                                                             | No       | -       | -                                   |
| `--edit`                        | -     | Open a temporary file in your editor; omit to start REPL mode                                                                                    | No       | `false` | -                                   |
| `--machine-user <MACHINE_USER>` | `-m`  | Machine user name for query execution, or `<auth>/<name>` to name its Auth service too. Falls back to the active profile's default machine user. | No       | -       | `TAILOR_PLATFORM_MACHINE_USER_NAME` |
| `--namespace <NAMESPACE>`       | `-n`  | TailorDB namespace a SQL query runs in; omit to infer it from the tables the query references                                                    | No       | -       | -                                   |
| `--app <APP>`                   | -     | Application a GraphQL query runs against (default: the only application the config defines; with several, required)                              | No       | -       | -                                   |
| `--newline-on-enter`            | -     | REPL: when true, Enter inserts a newline and Shift+Enter submits. Use --no-newline-on-enter to swap.                                             | No       | -       | -                                   |

See [Global Options](../cli-reference.md#global-options) for options available to all commands.

A query whose results are together larger than 4 MiB fails with `QUERY_RESULT_TOO_LARGE` after all of it ran: select fewer rows or fields, and leave out any write that is already stored. For GraphQL, the errors of individual fields are not shown either, so a write may have failed: check what is stored before you send it again.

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
