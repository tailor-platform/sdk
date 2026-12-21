---
"@tailor-platform/sdk": minor
---

**Breaking change (beta)**: two beta functions of `@tailor-platform/sdk/cli` take their options in the shape the rest of the API uses, instead of the CLI's.

- `runFunctionWatch()` takes the config file path as `configPath`, where it took `config`.
- `migrateGenerate()` takes each `renames`, `drops`, and `expandContracts` entry as an object instead of a `--rename`, `--drop`, or `--expand-contract` string: a field rename as `{ tableName, previousFieldName, fieldName }`, a table rename as `{ previousTableName, tableName }`, a nested member rename as `{ tableName, fieldName, previousPath, path }`, and a removal as `{ tableName, fieldName }`, `{ tableName }`, or `{ tableName, fieldName, path }`; a conversion is `{ tableName, fieldName }`. `@tailor-platform/sdk/cli` exports their types, `FieldRenameSpec`, `TypeRenameSpec`, `NestedMemberRenameSpec`, `FieldDropSpec`, `TypeDropSpec`, `NestedMemberDropSpec`, and `FieldExpandContractSpec`. An entry in none of these shapes, or with an empty name or path, rejects with `OPTIONS_INVALID`. A rename whose old and new names are the same matches no change and rejects with `MIGRATION_FLAG_UNMATCHED`, where the string form got `MIGRATION_RENAME_FLAG_INVALID`. `MIGRATION_RENAME_UNRESOLVED` from `migrateGenerate()` suggests these objects; `tailor tailordb migration generate` still suggests the flags.

`tailor tailordb migration generate` reads `--rename`, `--drop`, and `--expand-contract` before it loads the config, so a malformed value fails even when no namespace has migrations configured, where the command used to succeed without changes. The messages of `MIGRATION_RENAME_FLAG_INVALID`, `MIGRATION_DROP_FLAG_INVALID`, and `MIGRATION_EXPAND_CONTRACT_FLAG_INVALID` name only the flag, such as `Invalid --rename value "User.name"`.
