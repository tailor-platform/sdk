---
"@tailor-platform/sdk": patch
---

Delete the vaults and secrets that `defineSecretManager()` no longer declares after the application, the TailorDB, resolver, Auth, and IdP services, and the functions that the same deploy deletes, as `tailor remove` does. `tailor deploy`, `tailor tailordb migration test`, and the `deploy()` / `apply()` exports of `@tailor-platform/sdk/cli` used to delete them before those.
