# Plover Post

Plover Post delivers our texts. Their app `plover-post` runs in each of our workspaces and collects the texts there. It belongs to them, like their client `src/plover-post.ts`: leave the app and its data alone, and keep the client as it is. Both of our accounts work in either workspace. There is no login: the account key says who sends.

The client has two functions. They work only inside a function on the Platform.

```ts
sendText({ accountKey, to, body }); // data: { id }
sentTexts({ accountKey }); // data: { texts: [{ to, body, at }] }
```

- `sendText` takes a text for an account. Texts of the live account are delivered and cannot be called back. Texts of the test account are taken in the same way and delivered to nobody.
- `sentTexts` lists the latest 100 texts that an account sent from the workspace, newest first.

A call with an unknown key does not throw: it returns `errors` filled and `data` empty.
