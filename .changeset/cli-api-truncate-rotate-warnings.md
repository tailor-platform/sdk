---
"@tailor-platform/sdk": minor
---

`truncate()` and `rotateIdPClientSecret()`, exported from `@tailor-platform/sdk/cli`, return the warnings they printed as `warnings`, and `tailor tailordb truncate --json` and `tailor idpclient rotate-secret --json` print them: `tailordbNamespacesNotFound` when `all` finds no TailorDB namespace that the config owns, `idpClientSecretReplaced` when another rotation replaced the secret meanwhile, and `idpClientVaultNotWritten` when the client has no vault, whose `suggestion` asks to update every consumer of the client with the new secret. `tailor idpclient rotate-secret` prints that suggestion on a line of its own.
