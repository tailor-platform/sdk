---
"@tailor-platform/sdk": patch
---

`tailor deploy`, `tailor generate`, the `tailor seed` commands, `tailor tailordb migration test`, and the programmatic `apply()`, `generate()`, and `loadSeedContext()` now fail with `CONFIG_INVALID` when `userProfile.namespace`, `tenantProvider`, or a SCIM resource names a TailorDB namespace of the config that does not define the table, and when the config's only TailorDB namespace does not define the `userProfile` table. Before, the config was accepted and `deploy` sent the table reference as written. A namespace declared `external: true`, or one the config does not declare, is not checked. To fix it, set the namespace to the one that defines the table, or define the table in that namespace.
