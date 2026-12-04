---
"@tailor-platform/sdk": patch
---

Check `tailor.config.ts` against the Platform's own rules when loading it, so these settings stop a command with `CONFIG_INVALID` where they are set, instead of `tailor deploy` failing later at pre-flight validation or with a raw Platform error:

- An application name must be 3 to 30 lowercase letters, digits, or hyphens, starting and ending with a letter or digit, such as `my-app`. A `defineConfig()` name must also start with a letter. Every command that loads the config checks it; rename the application to fix it.
- IdP `allowedEmailDomains` entries must be hostnames, so `123` and `1.2.3.4` are rejected. `allowedReturnOrigins` takes at most 50 entries, each listed once and at most 253 characters long. The commands that load the IdP, such as `tailor generate` and `tailor deploy`, check them.

A machine user's `attributeList` now takes any UUID the Platform accepts, such as `00000000-0000-0000-0000-000000000001`.

`tailor deploy` and `tailor tailordb migration test` no longer fail pre-flight validation for an IdP whose `allowedReturnOrigins` lists two static-website placeholders, such as `["site-a:url", "site-b:url"]`.

Some validation messages now follow the Platform's wording, such as `must be at most 64 characters` and `allowedEmailDomains must be set when allowGoogleOauth is true`, and the AI gateway and execution policy names and keys share the wording of the other names.
