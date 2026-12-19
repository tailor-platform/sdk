---
"@tailor-platform/sdk": patch
---

Fix a login or token refresh on one Platform deleting the login saved for the default Platform. With logins that SDK 1.x saved under the email address, `tailor login -p <profile>` or `TAILOR_PLATFORM_URL=<url> tailor login` for another Platform, or any command that refreshed that Platform's token, also removed the default Platform's login for the same email, together with its keyring credentials. Default-Platform commands then failed until the next `tailor login`.
