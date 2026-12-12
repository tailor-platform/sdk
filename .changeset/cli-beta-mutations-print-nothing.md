---
"@tailor-platform/sdk": minor
---

**Breaking change (beta)**: these beta functions and options of `@tailor-platform/sdk/cli` no longer print or ask anything:

- `migrateGenerate()` no longer takes `yes`, asks no questions, prints no progress, and does not open `$EDITOR`. It calls the new `confirm` option with each confirmation it needs (`init` deleting the existing migrations, or a namespace's breaking changes), typed `MigrateGenerateConfirmation`, and writes nothing unless `confirm` returns true. Without `confirm`, it stops before writing with the new error code `MIGRATION_GENERATE_CONFIRMATION_REQUIRED`, which lists them in `context.confirmations`. Replace `yes: true` with `confirm: () => true`. It reports its steps through the new `onProgress` option, typed `MigrateGenerateProgressEvent`; open the written `migrate.ts` yourself.
- `migrateGenerate()` no longer asks whether a removed field or table was renamed, or whether to convert a change it cannot apply: it stops with `MIGRATION_RENAME_UNRESOLVED` unless `renames` or `drops` settles it, and with `MIGRATION_UNSUPPORTED_SCHEMA_CHANGE` unless `expandContracts` covers it. Its errors name the option beside the flag, such as `renames` / `--rename`.
- Each migration in the result of `migrateGenerate()`, and in `tailor tailordb migration generate --json`, gains `kind`: `initial`, `diff`, `dataOnly`, `expand`, or `contract`. `MIGRATION_RENAME_UNRESOLVED` lists the candidates in `context.candidates`. `GeneratedMigration`, `MigrateGenerateConfirmation`, `MigrateGenerateProgressEvent`, and `WarningChangeInfo` are exported.
- `runFunctionWatch()` no longer prints the schema snapshot check, the type definitions it generated, or the warning that it skipped the check. Read `typeDefinitions` and `schemaSnapshotCheckSkipped` on the watch it returns. Its new `allowSchemaDrift` option skips the check, and `SCRIPT_SCHEMA_DRIFT` names it beside `--allow-schema-drift`. When a profile denies overriding its machine user, `PROFILE_MACHINE_USER_OVERRIDE_DENIED` now names the `machineUser` passed to it as the override, not `TAILOR_PLATFORM_MACHINE_USER_NAME`, even when the two are equal.
- `deploy()` no longer takes `noSchemaCheck`: pass `schemaCheck: false`. `MIGRATION_REMOTE_DRIFT` names it in its suggestion, which `tailor deploy` printed as a separate line before.
- `deploy()` reports the progress of the TailorDB migrations it applies through `onProgress`, with events typed `TailorDBMigrationProgressEvent`, instead of printing it.

`tailor tailordb migration generate` opens each written `migrate.ts` in `$EDITOR` after it has generated every namespace.
