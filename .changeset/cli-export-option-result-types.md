---
"@tailor-platform/sdk": minor
---

`@tailor-platform/sdk/cli` exports the option and result types of its functions that it did not export before: `QueryOptions` and `QueryResult` for `query()`, `LoadWorkspaceIdOptions`, `LoadAccessTokenOptions`, `LoadConfigOptions`, `CompareSnapshotsOptions`, `AssertWritableOptions`, `AssertNoActiveScriptWorkflowOptions`, `CreatedWorkspaceInfo` for `createWorkspace()`, `WorkspaceDetailsWithExpiry` for `getWorkspace()`, `OrganizationTreeInfo` and `FolderTreeInfo` for `organizationTree()`, `EnsureConfigIdResult` for `ensureConfigId()`, `LoadConfigResult` for `loadConfig()`, `CommonArgsOptions` for `createCommonArgs()`, `ErrorEnvelope` for `errorToJson()`, `EnvFileArg` for `loadEnvFiles()`, `BuildOptionsSource` and `BuildOptions` for `buildOptionsOf()`, `ColumnTypeOptions` and `EffectiveDateDefault` for `bundleMigrationScript()`, and `MigrationFileType` for `getMigrationFilePath()`.
