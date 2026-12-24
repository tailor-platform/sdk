---
"@tailor-platform/sdk": patch
---

Migration scripts that `tailor tailordb migration generate` and `tailor tailordb migration script` write no longer fail with `internal error` on `tailor deploy` when an array or `db.object()` field becomes required, or when the `scale` of a decimal array changes. TailorDB accepts no SQL condition on an array or object field, so the scripts now read the rows in batches and check the field's value themselves. Values in a decimal array keep the digits beyond a smaller `scale` until a GraphQL update of the record rounds them.

To replace a script generated earlier, delete its `migrate.ts` and run `tailor tailordb migration script <number>`, with `--namespace <namespace>` when the config has several.
