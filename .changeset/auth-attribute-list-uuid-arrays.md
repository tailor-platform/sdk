---
"@tailor-platform/sdk": minor
---

**Breaking change**: `userProfile.attributeList` in `defineAuth()` now lists UUID array fields (`db.uuid({ array: true })`), whose UUIDs a signed-in user's `attributeList` holds. A non-array UUID field is now a type error: it never put a value into a signed-in user's list. Remove it from `attributeList`, which changes nothing at runtime, or keep those IDs in a UUID array field instead (turning an existing field into an array takes two migrations; see "Converting a field type" in the TailorDB migration docs). `UserAttributeListKey<User>` names the same fields. Only type checking changes: `tailor deploy` sends the same configuration as before.

`machineUsers[*].attributeList` now takes any number of UUIDs and may be omitted, whether or not `userProfile.attributeList` lists fields. Code that reads `machineUsers.<name>.attributeList` from the defined config gets `string[] | undefined` instead of a tuple.
