---
"@tailor-platform/sdk": minor
---

**Breaking change**: `truncate()`, `remove()`, `deleteWorkspace()`, `restoreWorkspace()`, `inviteUser()`, `updateUser()`, `removeUser()`, and `deleteFolder()`, exported from `@tailor-platform/sdk/cli`, now return what they changed instead of `undefined`, and their result types (`TruncateResult`, `RemoveResult`, `DeleteWorkspaceResult`, ...) are exported. A result holds the fields the matching `tailor` command prints with `--json`, except the `name` that `tailor workspace delete` and `tailor organization folder delete` look up for their confirmation and the `removedProfiles` of `tailor workspace delete`. `remove()` returns `complete: false` when it left in place resources tagged with the application's name that carry an application ID the config does not match; `tailor remove` warns about these, but callers of `remove()` could not tell before.

Code that awaits these calls is unaffected. TypeScript code that expects one of them to return `Promise<void>` no longer compiles:

- An annotation such as `const run: () => Promise<void> = truncate`: drop it, or use `Promise<unknown>`.
- A typed mock such as `vi.mocked(truncate).mockResolvedValue(undefined)`: resolve it with a result object.
- A call passed where `() => Promise<void>` is expected, such as `retry(() => truncate())`: write `retry(async () => { await truncate(); })`.
