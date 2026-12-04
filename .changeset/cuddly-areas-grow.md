---
"@tailor-platform/sdk": patch
---

Fix docs examples and editor hints that used names v2 removed or renamed, or an executor argument that does not exist. The testing guide's workflow resume example failed to typecheck: it no longer imports the removed `unauthenticatedTailorUser` and passes `caller` and `invoker` to `resolver.body`. The custom plugin guide's executor example reads `actor` instead of a `user` argument executors do not receive. The resolver `permission` docs and JSDoc refer to `context.caller` and the `invoker` option. The v2 migration guide now lists `WORKFLOW_TEST_ENV_KEY` and `unauthenticatedTailorUser` as removed from `@tailor-platform/sdk/test`.
