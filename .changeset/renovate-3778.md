---
"@tailor-platform/sdk": patch
---

Update `@secretlint/core` to v15, which changes what the `env` secret check reports:

- DigitalOcean, Doppler, Nuntiq, Postman, PyPI, Replicate, RubyGems, Sentry, Supabase, and Telegram tokens in `env` are now reported as errors.
- Classic GitHub tokens (such as `ghp_`) with an invalid checksum, such as made-up examples, are no longer reported as GitHub tokens. Tokens issued by GitHub are still reported.
