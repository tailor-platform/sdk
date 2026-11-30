---
"@tailor-platform/sdk": patch
---

`defineAuth()` now reports a `machineUserAttributes` field whose value is not a string, boolean, or array of them, such as `t.datetime()`, `t.int()`, or a date field under `defaultDateRepresentation: "temporal"`. The error is on the `defineAuth()` call, with the message under its `machineUserAttributes` entry. Before, a configuration that declared such a field and had any machine user failed to type-check with `Property 'at' is missing`, so only a configuration without machine users compiled. Declare such a field with `as: "string"` where it has one, or use a `t.string()` field.
