---
"@tailor-platform/sdk": patch
---

`defineAuth()` now reports a `machineUserAttributes` field whose value is not a string, boolean, or array of them, such as `t.datetime()`, `t.int()`, or a date field under `defaultDateRepresentation: "temporal"`, even when no machine user sets it. The error is on the `defineAuth()` call, with the message under its `machineUserAttributes` entry. Before, the field was accepted and `machineUsers[*].attributes` failed with `Type 'string' is not assignable to type 'never'` only when a machine user used it. Declare such a field with `as: "string"` where it has one, or use a `t.string()` field.
