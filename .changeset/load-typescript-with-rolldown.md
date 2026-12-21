---
"@tailor-platform/sdk": patch
---

Load TypeScript configuration and user modules with Rolldown. Enums, namespaces and constructor parameter properties remain supported. Syntax errors still include the source file and line, though the diagnostic wording can change. TailorDB migration checks and the remote schema check now ignore formatting differences in hook and validation expressions when their syntax trees match, so a workspace deployed by an earlier SDK can adopt migrations without a script mismatch, and a deploy with `--no-schema-check` keeps the script spelling the migrations recorded.
