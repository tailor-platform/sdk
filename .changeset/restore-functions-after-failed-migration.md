---
"@tailor-platform/sdk": minor
---

When a TailorDB migration fails and `tailor deploy` rolls its schema back, the functions the deploy had already updated now get back the code they had before it. Before, resolvers, executors, workflow jobs, and auth hooks kept the new code with the old tables, and resolvers and executors with the old `env` values too, so calls that used a new field or `env` key failed or returned wrong results until a later deploy succeeded. The same applies when the deploy fails before a migration changes the tables.

The functions keep the new code when a migration stays in progress or the pending migrations are all applied. A new `functionsKeepNewCode` warning names them when later migrations have not run, when the earlier code may not fit the tables, or when it could not be put back.

To do this, a deploy with pending migrations downloads the current code of the functions it updates before it uploads the new code. If it cannot read one, it stops with `DEPLOY_FUNCTION_CODE_UNREADABLE` before it changes a function or a table. Deploys without pending migrations are unchanged.
