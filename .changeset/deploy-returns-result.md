---
"@tailor-platform/sdk": patch
---

Internal refactoring: `tailor deploy` builds its result before printing it, and one step loads the deployed application information for both the result and `onDeployed` hooks. No user-facing behavior change.
