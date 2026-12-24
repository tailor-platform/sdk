---
"@tailor-platform/sdk-codemod": minor
---

Add `v3/attribute-list-to-attributes`, a migration that flags uses of `attributeList` in `userProfile`, in machine users, and on the runtime principal, which v3 removes. It has no transform, since the name each value gets is up to you; its description and prompt list the replacements.
