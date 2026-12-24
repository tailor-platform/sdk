---
description: "Run ad-hoc SQL or GraphQL queries from the tailor CLI, or explore data interactively in the query REPL."
politty:
  index:
    title: "Query Commands"
    description: "Run ad-hoc SQL/GraphQL queries or enter the interactive REPL."
---

{{politty:command:query}}

**JSON Output**

With `--json`, SQL rows are in `results` and a GraphQL response is in `result`:

```bash
tailor query --engine sql --json -q 'SELECT "title" FROM "Item" LIMIT 1'
# {"results":[{"title":"First"}],"rowCount":1}
tailor query --engine gql --json -q '{ items(first: 1) { edges { node { title } } } }'
# {"result":{"data":{"items":{"edges":[{"node":{"title":"First"}}]}}}}
```

SQL that writes rows adds `affectedRows`, and several SQL statements print an array with one such object for each. The command exits with 0 when a GraphQL response with status 200 holds errors, so check `result.errors`.
