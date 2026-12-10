---
"@tailor-platform/sdk": patch
"@tailor-platform/eslint-plugin-sdk": patch
---

The bundled docs gain a TailorDB SQL page (`docs/services/tailordb/sql.md`): the SQL TailorDB accepts from functions and migration scripts, the rejected constructs that the lint rule and the TailorDB test mocks catch with what to write instead, and row locks and the default `read committed` isolation level. The TailorDB docs also state that a `.permission()` rule covers whole records, so a field only some callers may read goes in a separate table. The `no-unsupported-tailordb-sql` README links to the page instead of listing the constructs.
