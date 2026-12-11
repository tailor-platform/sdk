---
"@tailor-platform/sdk": patch
---

Internal refactoring: the architecture graph now reads static website `name:url[/path]` references with the same parser `tailor deploy` resolves them with. No user-facing behavior change.
