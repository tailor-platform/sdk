---
"@tailor-platform/sdk": minor
---

`@tailor-platform/sdk/cli` exports the option and result types of its functions that it did not export before: `QueryOptions` and `QueryResult` for `query()`, `LoadWorkspaceIdOptions`, `LoadAccessTokenOptions`, `LoadConfigOptions`, `CompareSnapshotsOptions`, `AssertWritableOptions`, `AssertNoActiveScriptWorkflowOptions`, `CreatedWorkspaceInfo` for `createWorkspace()`, `WorkspaceDetailsWithExpiry` for `getWorkspace()`, `OrganizationTreeInfo` and `FolderTreeInfo` for `organizationTree()`, `EnsureConfigIdResult` for `ensureConfigId()`, `CommonArgsOptions` for `createCommonArgs()`, `ErrorEnvelope` for `errorToJson()`, and the types these reach (`BuildOptions`, `BuildOptionsSource`, `ColumnTypeOptions`, `EffectiveDateDefault`, `MigrationFileType`).
