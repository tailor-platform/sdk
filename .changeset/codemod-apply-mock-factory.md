---
"@tailor-platform/sdk-codemod": patch
---

`v3/cli-apply-to-deploy` now reports a test mock or another call that names `@tailor-platform/sdk/cli` in a file whose `apply` or `ApplyOptions` it rewrote, such as a mock whose factory is defined in another file, which still defines `apply` after the upgrade. It also counts `ApplyOptions` read as a type, so a namespace import read only as `cli.ApplyOptions` under a shadowing local binding is reported.
