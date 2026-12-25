---
"@tailor-platform/sdk-codemod": minor
---

Add the `v3/kysely-type-temporal-default` codemod, which `tailor upgrade` runs when you upgrade to v3. v3 changes the default of the `temporal` option of `kyselyTypePlugin()` to `true`; the codemod adds `temporal: false` to calls that leave the option out, so the generated types and the values `getDB()` returns stay the same, and reports calls whose options it cannot read or where the same file shows that `temporal` may be `undefined`
