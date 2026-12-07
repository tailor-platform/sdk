---
"@tailor-platform/eslint-plugin-sdk": patch
---

`no-unsupported-tailordb-sql` now also reports `CASE`; `USING`; `vector_similarity` anywhere but `ORDER BY vector_similarity(column, value)`; a parameter on the left of `IS NULL`, `IN`, `BETWEEN`, `LIKE`, or `~`; `ON CONFLICT` without a target column; a parameter in the select list, in `RETURNING`, or in an aggregate's argument; an aggregate as part of a select-list expression; an `ORDER BY` item other than a column, a select-list alias, or `vector_similarity(column, value)`; `IS` other than `IS NULL` or `IS NOT NULL`; `.over()`; a row value such as `(a, b)` from `eb.refTuple()` or `eb.tuple()`, or written in raw SQL beside a comparison operator, or before `IN` or `NOT IN`; and, in raw SQL, a parenthesized `LIMIT` or `OFFSET`, `AS` and a name followed by `(`, and a `::` cast. An existing setup may report more. It no longer reports `RETURNING (expr)` in raw SQL as a function.
