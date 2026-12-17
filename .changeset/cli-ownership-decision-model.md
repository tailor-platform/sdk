---
"@tailor-platform/sdk": patch
---

Internal refactor: `tailor deploy` decides who owns an existing resource with a model whose invariants are checked over every input, instead of branches in the ownership tracker. What deploy takes over, refuses, or leaves alone is unchanged.
