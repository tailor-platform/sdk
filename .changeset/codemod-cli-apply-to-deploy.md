---
"@tailor-platform/sdk-codemod": minor
---

Add the `v3/cli-apply-to-deploy` codemod. In files that import from `@tailor-platform/sdk/cli`, it imports `deploy` and `DeployOptions` in place of the deprecated `apply` and `ApplyOptions` and renames their uses, re-exports them under the names the file re-exported, and rewrites `apply` and `ApplyOptions` read through a namespace import. It reports an import of `apply` or `ApplyOptions` in a file that already binds `deploy` or `DeployOptions` or binds the old name again, a dynamic or type `import()` of the module in a file that names them, a shadowed namespace import or one used other than as a member access, an `export *` of the module, and any other call that names the module, such as a test mock or `vi.importActual()`, in a file that names `apply` or `ApplyOptions`.
