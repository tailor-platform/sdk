---
"@tailor-platform/sdk": patch
---

Internal refactoring: deploy reads the plans it reuses on a rebuild from one list, and the names it checks for resources applied by another SDK version from the same definitions as its duplicate-name check. No user-facing behavior change.
