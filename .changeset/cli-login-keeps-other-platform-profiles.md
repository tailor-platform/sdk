---
"@tailor-platform/sdk": patch
---

Fix a login or token refresh on one Platform pointing the profiles of another Platform, and the current user, at its own user ID. With logins that SDK 1.x saved under the email address, `tailor login` or a token refresh on the default Platform rewrote the user of every profile with that email, so `-p <profile>` for another Platform failed with `User "<id>" not found.` and `tailor login -p <profile>` with `PROFILE_USER_MISMATCH`; a login or refresh through such a profile likewise replaced the current user and the user of default-Platform profiles. Now only the profiles of the Platform the login belongs to are updated, and the current user only when commands without a profile use that Platform.
