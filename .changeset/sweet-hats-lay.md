---
"@tailor-platform/sdk": patch
---

Fix `tailor tailordb migration script <number> --with-test` failing with `MIGRATION_TEST_EXISTS` when the requested tests already exist but `db.pglite.ts` or `migrate.ts` is missing: it now writes the missing files. A stale `--no-script` record it clears no longer ends in that error either.
