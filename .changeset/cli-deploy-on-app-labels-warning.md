---
"@tailor-platform/sdk": minor
---

**Breaking change**: the `onAppLabelsDropped` warning, which `deploy()` from `@tailor-platform/sdk/cli` and `tailor deploy --json` report only for a `defineWorkspace()` or `defineApp()` config (Beta) when a resource has no room for its `sdk-on-app-*` labels, has a `message`, a `suggestion`, and its facts in `context` like other warnings. Code that reads it, such as a handler that narrows a deploy warning by `type`, reads `context.resourceType` (a `string`), `context.name`, and `context.applications` in place of `resourceType`, `name`, and `applications`. A failed deploy now lists it in the error's `context.warnings`, and the result's `warnings` lists it among the other warnings the deploy reported, in the order it reported them. `tailor deploy` and `tailor tailordb migration test` print its suggestion on a line of its own.
