---
"@tailor-platform/sdk-codemod": patch
---

Fix `v3/secrets-get-to-secretmanager`, which `tailor upgrade` runs, reporting `.get()` and `.getAll()` only on an object named `secrets`. It now also reports them on a `defineSecretManager()` object with another name that contains `secret`, such as `mailSecrets`, and no longer reports reading a property of the record that `secretmanager.getSecrets()` returns
