---
"@tailor-platform/sdk": patch
---

Fix `avg()` over an integer column reading back from PGlite as a numeric string (or a `Decimal` with `kyselyTypePlugin({ decimal: true })`) instead of the number the platform returns. The PGlite schema scripts that `tailor generate` writes for `kyselyTypePlugin({ pgliteSchemaPath })`, and that `tailor tailordb migration generate` and `tailor tailordb migration script` write as a migration's `db.pglite.ts`, now make it a number. Run `tailor generate` to update the `pgliteSchemaPath` script, and run the script on each PGlite instance, including one made with `clone()` or reopened from a `dataDir`. An existing migration's `db.pglite.ts` is left as it is; to regenerate it, delete it and run `tailor tailordb migration script <number> --with-test`.
