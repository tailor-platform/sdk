---
"@tailor-platform/sdk": patch
---

Fix TailorDB validators and table update hooks that received `undefined` for a field the record has no value for: an optional field a create leaves out, and that no update has set since. A field validator such as `({ value }) => value === null || value.length <= 3 ? undefined : "too long"` threw on such a create.

- A field's validators are no longer called for an optional field that has no value, or for a required field set to `null`, which now fails as required.
- A table's `.validate()` and the `oldRecord` of a table's update hook see a field that has no value as `null`.
- In a table's `.validate()`, the types of `newRecord.id` and `.serial()` fields now include `null` while `oldRecord` is `null`, since a create can leave them unassigned until the record is saved.

The next `tailor deploy` updates every table with field validators, a table `.validate()`, or a table update hook.

Some code changes behavior or fails type checking:

- A field validator on an optional field that rejected a missing value, such as `({ value }) => (value ? undefined : "required")`, no longer runs when a create leaves the field out, so the create succeeds. To keep rejecting it, check the field in the table's `.validate()`: `if (newRecord.note === null) issues("note", "required")`.
- A table `.validate()` that reads `newRecord.id` or a `.serial()` field as a string or number. Check `oldRecord !== null` first, or handle `null`.
- A table `.validate()`, or a table update hook reading `oldRecord`, that compared a field with `undefined` or checked for its key (`in`, `Object.keys`). Compare with `null`.
- A table update hook that returns `...oldRecord` now returns `null` for fields the record has no value for, so those fields' validators run with `null` in the same update, and one that rejects `null` rejects the update. Return only the fields the hook changes.
