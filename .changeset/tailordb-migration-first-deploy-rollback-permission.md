---
"@tailor-platform/sdk": patch
---

Fix `tailor deploy` deleting the GraphQL permission of a baseline table when the first migration of a TailorDB namespace deployed for the first time fails. The rollback removed the permission of every table the deploy had created from `0000`, so each later deploy stopped with `MIGRATION_REMOTE_DRIFT` (`permission_mismatch`) until the namespace was reset with `tailor tailordb migration sync 0000`. The rollback now leaves those tables with the permission `0000` gives them, and the next deploy runs the failed migration again. The other namespaces of the same deploy that are deployed for the first time, whose migrations the failed deploy did not reach, get the permissions of their `0000` tables as well.
