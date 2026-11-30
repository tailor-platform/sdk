---
"@tailor-platform/sdk": patch
---

`defineAuth()` now reports a `machineUserAttributes` field whose value is not a string, boolean, or array of them, such as `t.datetime()` or a date field under `defaultDateRepresentation: "temporal"`, at the field itself. Before, the field was accepted and `machineUsers[*].attributes` failed with `Type 'string' is not assignable to type 'never'`. Declare such a field with `as: "string"`, or use a `t.string()` field.
