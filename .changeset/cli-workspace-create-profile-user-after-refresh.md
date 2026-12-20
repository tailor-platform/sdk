---
"@tailor-platform/sdk": patch
---

Fix `tailor workspace create --profile-name` saving the email address as the profile's user when the command itself refreshed a login that SDK 1.x had saved under the email address and moved it to the user ID. The profile now holds the user ID, as one made with `tailor profile create` does, so it keeps working after the email address changes on the Platform.
