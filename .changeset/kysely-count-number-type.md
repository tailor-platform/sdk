---
"@tailor-platform/sdk": patch
---

`eb.fn.countAll()` and `eb.fn.count("id")` on a `getDB()` query are now typed as `number` without a type argument, instead of `string | number | bigint`. The platform always returns a count as a number, so `Number()` and `<number>` are no longer needed. A type argument you already pass, such as `countAll<number>()`, keeps working. `sum`, `avg`, `min`, and `max` are unchanged: they return a string for a `db.decimal()` field. The typing is a module augmentation of `kysely`, so it also applies to a `Kysely` you import from `kysely` yourself when it resolves the same package; pass `countAll<string>()` there if the driver returns counts as strings.
