---
"@tailor-platform/sdk": patch
---

Fix `enumConstantsPlugin` writing a file that does not compile when the description of an enum field or of one of its values contains `*/`, such as `db.enum(["open", "closed"]).description("Matches **/*.ts")`. The description ended the comment above the generated constant; it is now written as `*\/`.
