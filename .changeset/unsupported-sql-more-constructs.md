---
"@tailor-platform/eslint-plugin-sdk": patch
---

`no-unsupported-tailordb-sql` now also reports `CASE`, `USING`, `vector_similarity` anywhere but `ORDER BY vector_similarity(column, value)`, a parameter on the left of `IS NULL`, `IN`, `BETWEEN`, `LIKE`, or `~`, and, in raw SQL, a parenthesized `LIMIT` or `OFFSET` and `AS` and a name followed by `(`, so an existing setup may report more. It no longer reports `RETURNING (expr)` in raw SQL as a function.
