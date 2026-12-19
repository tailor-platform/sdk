---
"@tailor-platform/sdk": patch
---

`enumConstantsPlugin` now refuses an enum whose values are given the same key in the generated constant, such as `db.enum(["in-progress", "in_progress"])`, with an error naming the field and the two values. `tailor generate` used to write a constant with the key twice, which does not type-check and holds only one of the values. A value listed twice is written once.
