---
"@tailor-platform/sdk": minor
"@tailor-platform/sdk-plugin-seed": minor
---

`seedPlugin` and the `tailor seed` commands now support a `defineWorkspace()` config whose Auth services use several built-in IdPs, which `tailor generate` rejected with `SEED_IDP_USER_AUTH_AMBIGUOUS` before. The users of each IdP go by `<idp>._User`, such as `seed/data/shop-idp._User.jsonl` and `tailor seed apply shop-idp._User`. With one IdP they still go by `_User`.

`tailor seed validate` now also checks unique fields and indexes in every namespace when several namespaces define a table with the same name. Before, it checked them in only one of those tables.
