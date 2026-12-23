---
"@tailor-platform/sdk-codemod": patch
---

Fix `v3/config-to-workspace`, which `tailor upgrade` runs, merging a config with the wrong one when several configs define the service it declares as `external`. The codemod took the first by path, so an admin config that uses the `main-db` of a staging and a production config was merged with one of them. It now uses the config that holds the `defineAuth()` call of an `auth.asExternal()`, that is deployed together with it, or that defines another service it uses, and otherwise leaves all of them as they are and reports them. A config the codemod cannot merge, such as one that already uses `defineApp()`, counts as a possible owner too. The warning for a config that stays `defineConfig()` also names the files whose findings say why.
