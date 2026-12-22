---
"@tailor-platform/sdk": patch
---

Fix `tailor deploy` not finishing the vault of an IdP client after a deploy that failed half-way. When a deploy created an IdP client but failed before it stored the client's secret in the `idp-<namespace>-<client>` vault, later deploys reported the client as unchanged and succeeded, so an Auth service's built-in IdP read a vault or secret that did not exist. Deploy now creates the missing vault or secret of an existing client. It also deletes a removed client's vault before the client, so a deploy that fails in between deletes both when it runs again instead of leaving the vault in the workspace.
