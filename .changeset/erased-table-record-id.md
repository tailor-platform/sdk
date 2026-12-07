---
"@tailor-platform/sdk": patch
---

`output<...>` of a table typed `TailorAnyDBType` or `TailorDBType` without type arguments, such as the context table of a plugin executor, now has `id: string` instead of no fields, so `newRecord` and `oldRecord` of its record triggers can read `.id`, also in a helper generic over `T extends TailorAnyDBType`. Args you build yourself for such a trigger, such as a fixture passed to `executor.operation.body(...)`, now need `id` and no other record keys, and `.files()` on such a table rejects the key `id`, as it does on a `db.table(...)` table.
