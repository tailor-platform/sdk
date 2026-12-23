---
"@tailor-platform/sdk": patch
"@tailor-platform/sdk-codemod": patch
"@tailor-platform/sdk-plugin-setup": patch
"@tailor-platform/sdk-plugin-seed": patch
---

Internal refactoring: split the functions that plan static websites, generate CI workflows, apply seed data, and run codemods into smaller ones. No user-facing behavior change.
