---
"@tailor-platform/create-sdk": minor
"@tailor-platform/sdk": patch
---

New projects limit writes: in the `executor`, `generators`, `resolver`, `tailordb`, and `workflow` templates, the GraphQL API lets only users with the `admin` role write the tables that any logged-in user could write before, and in `static-web-site` only `ADMIN` users can create, update, or delete users, including through queries in functions. Logged-in users can still read them. The `executor` template's `daily-cleanup` runs as the `admin` machine user instead of anonymously. Each template's `.oxlintrc.json` enables the three rules `@tailor-platform/eslint-plugin-sdk` adds. The docs describe when an optional resolver input is `null`, the SQL that TailorDB accepts, and the lint rules that check these.
