---
"@tailor-platform/sdk": patch
---

Fix `tailor deploy` and `tailor tailordb migration sync` pointing to each other when a namespace holds the leftover in-progress record of a migration its checkpoint already covers and its tables differ from that checkpoint. `migration sync` now accepts such a record and removes it. `tailor deploy` and `migration validate` ask you to restore the changed label when the in-progress record does not follow the checkpoint, instead of suggesting a `migration resolve` that refuses it, and `tailor deploy` reports such a record, or one it cannot read, before schema drift.
