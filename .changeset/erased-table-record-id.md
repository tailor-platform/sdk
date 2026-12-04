---
"@tailor-platform/sdk": patch
---

Record triggers on a table typed `TailorAnyDBType` or `TailorDBType` without type arguments, such as the context table of a plugin executor, now type `newRecord` and `oldRecord` with `id: string` instead of no fields, so reading `.id` typechecks. Args you build yourself for such a trigger, such as a fixture passed to `executor.operation.body(...)`, now need `id` and no other record keys. The soft-delete example in the custom plugin guide and the `withPluginContext` JSDoc example now typecheck: their executors create `getDB` with `createGetDB<Record<string, PluginDBSchema>>()`, the guide's `tailor.config.ts` imports the plugin's named `softDeletePlugin` factory, and the archive table's `deletedBy` is optional so the executor writes `null` instead of the non-UUID string `"system"` when no actor is present.
