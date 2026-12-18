---
"@tailor-platform/sdk": patch
---

Load TypeScript configuration and user modules with Rolldown. Enums, namespaces and constructor parameter properties remain supported. Syntax errors still include the source file and line, though the diagnostic wording can change. TailorDB migration checks now ignore formatting differences in hook and validation expressions when their syntax trees match.
