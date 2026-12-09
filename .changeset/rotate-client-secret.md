---
"@tailor-platform/sdk": minor
---

Add `tailor machineuser rotate-secret` and `tailor idpclient rotate-secret` to replace the client secret of a machine user or an IdP client while keeping its client ID, for example after a secret leaks. When the builtin IdP of your Auth service reads an IdP client's secret, `idpclient rotate-secret` also stores the new secret there, so logins keep working. A vault that `tailor deploy` would create for the client but that no builtin IdP reads is written only when `--vault-name` names it. If that step fails, the command prints the new secret and exits with an error, and `tailor idpclient resync-secret` stores the current secret again without rotating. Both commands accept `<namespace>/<name>`, which works without a config file, and ask for confirmation unless `--yes` is passed. The same operations are available from `@tailor-platform/sdk/cli` as `rotateMachineUserSecret`, `rotateIdPClientSecret`, and `resyncIdPClientSecret`.
