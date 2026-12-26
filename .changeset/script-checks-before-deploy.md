---
"@tailor-platform/sdk": minor
---

The CLI now finds two problems in TailorDB hooks and validators and in executor callbacks before a deploy changes anything:

- Commands that load tables, such as `tailor deploy` and `tailor generate`, warn when a hook or validator uses a name that the platform does not have, such as the global `performance` or a Node.js module. Reading it throws, and the record is not saved. The new `tailordbScriptNamesUnavailable` warning names the table, its file, the hook or validator, and the names; a name read only behind a `typeof` check is left out.
- `tailor deploy`, also with `--dry-run`, and `tailor tailordb migration test` stop with `DEPLOY_VALIDATION_FAILED` when a script is longer than the 10,000 characters that the platform accepts. Until now, the platform rejected it after a part of the deploy was applied. The create hooks of a table count together, as do its update hooks and its validators.
