---
"@tailor-platform/sdk-plugin-setup": minor
---

`tailor setup ci branch --migration-test` takes `--migration-test-data seed`, which generates a migration test job that loads the seed data of `seedPlugin` instead of cloning the source workspace's records. Use it when a clone cannot run: after a table was handed over to another tool with the `sdk-keep` label, or for a `defineWorkspace()` config that deploys several applications. The default stays `clone`, and the workflows generated without the option do not change.
