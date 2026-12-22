---
"@tailor-platform/sdk": patch
---

Fix `tailor deploy` leaving tables in maintenance mode when the first migration of a TailorDB namespace deployed for the first time fails. The tables the deploy had created from `0000` kept the GraphQL create, update, and delete operations disabled and published no record events, and no warning named them. They now leave maintenance mode before the error is reported, like tables that already existed.
