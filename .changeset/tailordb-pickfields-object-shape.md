---
"@tailor-platform/sdk": patch
---

Fix `pickFields(keys, options)` losing the declared fields of a `db.object()` field in its types. `picked.address.fields` accepted any key; it now lists the fields the object declares, as `pickFields(keys)` and `field.clone(options)` already did, so a misspelled key is a type error.
