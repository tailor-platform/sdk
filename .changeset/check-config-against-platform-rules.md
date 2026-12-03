---
"@tailor-platform/sdk": patch
---

Check `tailor.config.ts` against the Platform's own rules when loading it, so `tailor generate`, `tailor deploy`, and the other commands that load the config stop with `CONFIG_INVALID` at the offending setting, instead of `tailor deploy` failing later at pre-flight validation or with a raw Platform error:

- An application name must be 3 to 30 lowercase letters, digits, or hyphens, starting and ending with a letter or digit, such as `my-app`. A `defineConfig()` name must also start with a letter. Rename the application to fix it.
- IdP `allowedEmailDomains` entries must be hostnames, so `123` and `1.2.3.4` are rejected. `allowedReturnOrigins` takes at most 50 entries, each listed once and at most 253 characters long.

A machine user's `attributeList` now takes any UUID the Platform accepts, such as `00000000-0000-0000-0000-000000000001`.

`tailor deploy` no longer fails pre-flight validation for an IdP whose `allowedReturnOrigins` lists two static-website placeholders, such as `["site-a:url", "site-b:url"]`.

Some validation messages now follow the Platform's wording, such as `must be at most 64 characters` and `allowedEmailDomains must be set when allowGoogleOauth is true`.
