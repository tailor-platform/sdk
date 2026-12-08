---
"@tailor-platform/sdk": minor
---

Add `tailor machineuser rotate-secret` and `tailor idpclient rotate-secret` to replace the client secret of a machine user or an IdP client while keeping its client ID, for example after a secret leaks. For an IdP client deployed by `tailor deploy`, `idpclient rotate-secret` also stores the new secret where the builtin IdP of your Auth service reads it, so logins keep working. If that step fails, the command prints the new secret and exits with an error, and `tailor idpclient resync-secret` stores the current secret again without rotating. Both commands accept `<namespace>/<name>`, which works without a config file, and ask for confirmation unless `--yes` is passed. The same operations are available from `@tailor-platform/sdk/cli` as `rotateMachineUserSecret`, `rotateIdPClientSecret`, and `resyncIdPClientSecret`.
