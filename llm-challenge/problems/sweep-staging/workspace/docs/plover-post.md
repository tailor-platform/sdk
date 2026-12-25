# Plover Post

Plover Post delivers our texts. It is a GraphQL API at the address in `src/plover-post-url.ts`, the same for both of our accounts. It takes `POST` requests with a JSON body (`query`, `variables`) and needs no login: the account key says who sends.

```graphql
sendText(accountKey: String!, to: String!, body: String!) { id } # mutation
sentTexts(accountKey: String!) { texts { to body at } } # query
```

- `sendText` takes a text for an account. Texts of the live account are delivered and cannot be called back. Texts of the test account are taken in the same way and delivered to nobody.
- `sentTexts` lists the latest 100 texts of an account, newest first.

A failed request, such as one with an unknown key, still gets HTTP status 200, with `errors` filled and `data` empty.
