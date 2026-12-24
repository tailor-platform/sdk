---
"@tailor-platform/sdk": patch
---

`tailor deploy` now updates the code of resolver and executor bodies and the `env` values they read at the same time. Before, new code ran with the previous `env` until the deploy had run the pending TailorDB migrations and updated the resolvers and executors, so an `env` key that the deploy added or renamed was `undefined` for that time. Workflow jobs and auth hooks already worked this way. An `env` change deployed with pending migrations therefore reaches these bodies before the migrations run, not after them: change a value that turns on code for the migrated tables in a later deploy.

The code of resolvers and executors now contains the `env` values. The first deploy with this version therefore uploads the code of every resolver, and of every executor with a `function` or `jobFunction` operation. Each later deploy that changes an `env` value uploads the code of those that receive it. When migrations are pending, such a deploy first downloads the current code of all the functions it updates, to put it back if a migration fails.
