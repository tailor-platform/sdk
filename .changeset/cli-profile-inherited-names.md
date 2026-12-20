---
"@tailor-platform/sdk": patch
---

Fix profile and user names that every JavaScript object inherits, such as `constructor` or `toString`, being taken for saved ones. `tailor profile create constructor` and `tailor workspace create --profile-name constructor` failed with `PROFILE_EXISTS`, `tailor profile delete` and `tailor profile update` reported success without changing anything, and `-p constructor` ran as the current user instead of failing with `PROFILE_NOT_FOUND`. These names now work like any other. `__proto__` is the exception: creating a profile with that name fails with `PROFILE_OPTIONS_INVALID`.
