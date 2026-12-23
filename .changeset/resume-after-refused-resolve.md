---
"@tailor-platform/sdk": patch
---

`tailor deploy` now finishes a multi-step migration after `tailor tailordb migration resolve --complete` was refused partway. With maintenance mode on, it stopped with `cannot use field tailor.v1.TailorDBType.DisableGqlOperations.create with message undefined`, and the deploy after it with `MIGRATION_REMOTE_DRIFT`. In a workspace that already stops with that second error, run `tailor deploy --no-schema-check` once: it resumes from the steps that have not completed. If that deploy stops with `expected non-null value, got null`, a record was written without a value for a field the migration removes: repair the data the remaining steps would have written, then run `tailor tailordb migration resolve --complete`.

A required field that the migration removes comes back as optional in a table that had already lost it, so the remaining steps can read `null` from a record written in the meantime. A step that copies the field should skip those records.

A `tailor deploy --no-schema-check` that applies migrations no longer stops with the first error either when the workspace has a table the migrations do not include.
