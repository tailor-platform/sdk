---
"@tailor-platform/sdk": patch
---

Fix `tailor tailordb migration script <number> --with-test` failing with `MIGRATION_TEST_EXISTS` when the requested tests already exist but `db.pglite.ts` or `migrate.ts` is missing: it now writes the missing `db.pglite.ts`, or `migrate.ts` with its type files. A run that clears a stale `--no-script` record no longer fails with that error either. When `db.pglite.ts` is missing and cannot be generated for the migration's schema, `--with-test` now fails with `MIGRATION_PGLITE_SCHEMA_UNSUPPORTED` before adding any file when `migrate.pglite.test.ts` exists, or when the run would otherwise change nothing.
