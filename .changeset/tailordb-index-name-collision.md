---
"@tailor-platform/sdk": patch
---

`.indexes()` now throws when two different composite indexes of a table end up with the same name, instead of keeping only the last one. This happened when a `name` was written twice, when a `name` equaled the name derived for another index, when one field list was declared both unique and not unique, and when two field lists joined to the same derived name, such as `["a_b", "c"]` and `["a", "b_c"]` (both `idx_a_b_c`); a declared unique index could be dropped from the deployed table without any message. Set `name` on one of the indexes to keep both. An index named `__proto__`, which was dropped the same way, is now refused.
