---
"@tailor-platform/sdk": patch
---

Fix `tailor seed validate` and `tailor seed studio` failing with a `TypeError` that named no file or row when a seed row left out a required field, or set it to `null`, and the table's `.validate()` used the field's value, such as `newRecord.title.length`. Seed row validation (`createStandardSchema` from `@tailor-platform/sdk/test`) now checks the row's fields first: missing required fields, values of the wrong type, and field validators. It reports their issues for that row, and runs the table's `.validate()` only on rows whose fields pass, so a row's table-level issues appear once its field issues are fixed.
