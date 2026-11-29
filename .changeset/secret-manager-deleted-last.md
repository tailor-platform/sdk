---
"@tailor-platform/sdk": patch
---

Delete the vaults and secrets that `defineSecretManager()` no longer declares after every other resource a deploy deletes, as `tailor remove` does. `tailor deploy` and `tailor tailordb migration test` used to delete them before the application, the services, and the functions the same deploy deletes.
