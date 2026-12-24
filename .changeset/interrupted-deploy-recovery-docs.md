---
"@tailor-platform/sdk": patch
---

The TailorDB migration docs now explain how to recover when the process of `tailor deploy` was killed partway and the next deploy fails with `MIGRATION_REMOTE_DRIFT`: run `tailor tailordb migration sync <N>` with the current migration of the namespace, then deploy again.
