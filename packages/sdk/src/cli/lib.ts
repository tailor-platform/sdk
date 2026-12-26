// CLI API exports for programmatic usage
import {
  deploy,
  type AppliedDeployResult,
  type BuildOnlyDeployOptions,
  type BuildOnlyDeployResult,
  type DeployOptions,
  type DeployResult,
  type DryRunDeployResult,
} from "./deploy/deploy";
import { registerTsHook } from "./process/register-ts-hook";

await registerTsHook(new URL("./ts-hook.mjs", import.meta.url));

// CLI foundation shared with plugins. Plugins resolve this package at runtime,
// so logger state (--json / --verbose) set through these args reaches the SDK
// code paths they call into. The @politty/zod surface is re-exported for the
// same reason: arg metadata (aliases, env bindings, effects) lives in a
// @politty/zod module-level registry, so registration and parsing must use
// one @politty/zod copy.
export { arg, defineCommand, runCommand, runMain } from "@politty/zod";
export { logger, styles, type LogMode, type LogOptions, type OutOptions } from "./ui/logger";
export { definePublicAppCommand as defineAppCommand } from "./args/command";
export { logBetaWarning } from "./ui/beta";
export { canPrompt, prompt } from "./ui/prompt";
export {
  untilInterrupted,
  withPublicCommandDeployLock as withCommandDeployLock,
  type CommandDeployLock,
  type DeployLockArgs,
  type InterruptibleArgs,
} from "./platform/deploy-lock-command";
export { printTypeDefinitions } from "./generate/type-definitions-output";
export { printTruncateProgress } from "./commands/tailordb/truncate";
export { WORKSPACE_NAME_MAX_LENGTH, workspaceNameSchema } from "./workspace/workspace-name";
export {
  createCommonArgs,
  workspaceArgs,
  configArg,
  confirmationArgs,
  deployLockArgs,
  deploymentArgs,
  loadEnvFiles,
  loadEnvFilesFromArgv,
  type CommonArgsType,
  type CommonArgsOptions,
  type EnvFileArg,
} from "./args/args";
export {
  // oxlint-disable-next-line typescript/no-deprecated -- only a comma-separated configPath is deprecated
  deploy,
  type AppliedDeployResult,
  type BuildOnlyDeployOptions,
  type BuildOnlyDeployResult,
  type DeployOptions,
  type DeployResult,
  type DryRunDeployResult,
};
/**
 * @deprecated since 2.56.0 — use {@link deploy} instead. codemod: v3/cli-apply-to-deploy
 */
// oxlint-disable-next-line typescript/no-deprecated -- only a comma-separated configPath is deprecated
export const apply: typeof deploy = deploy;
/**
 * @deprecated since 2.56.0 — use {@link DeployOptions} instead. codemod: v3/cli-apply-to-deploy
 */
export type ApplyOptions = DeployOptions;
export type { DeployRunWarning } from "./deploy/deploy";
export type { BundledScripts } from "./deploy/function-registry";
export type { DeployPlan } from "./deploy/plan-report";
export type { KeptResource } from "./deploy/protection-label";
export type { ConfirmDeployPlan } from "./deploy/review";
export type {
  DeployApplyProgressEvent,
  DeployBuildProgressEvent,
  DeployLockProgressEvent,
  DeployProgressEvent,
  DeployWorkspaceProgressEvent,
  DeployWorkspaceSelection,
  DeployWorkspaceSummary,
  TailorDBMaintenancePhase,
  TailorDBMaintenanceReport,
  TailorDBMigrationProgressEvent,
  TailorDBMigrationScriptTiming,
} from "./deploy/progress-events";
export { ensureConfigId, type EnsureConfigIdResult } from "./deploy/config-id-injector";
export {
  TAILOR_LOCK_FILENAME,
  TAILOR_LOCK_VERSION,
  appIdLockKey,
  findAppIdLock,
  lockVersionFor,
  parseAppIds,
  parseLockWorkspaces,
  planAppIds,
  removeAdoptedConfigIds,
  resolveAppId,
  type AppIdEntry,
  type AppIdEntryInput,
  type AppIdLock,
  type AppIdMove,
  type AppIdMoveConfirmation,
  type AppIdPlan,
  type AppIdPlanMode,
  type AppIds,
  type LockVersionInput,
  type PlanAppIdsParams,
  type RemoveAdoptedConfigIdsResult,
  type ResolveAppIdParams,
} from "./deploy/app-id-lock";
export { generate, type GenerateResult } from "./commands/generate/service";
export type {
  GeneratedPluginFile,
  GenerateOptions,
  GenerateProgressEvent,
} from "./commands/generate/options";
export { listProfileInfos } from "./commands/profile/list";
export { createProfile, type CreateProfileOptions } from "./commands/profile/create";
export { listLoggedInUsers } from "./commands/user/list";
export type { ProfileInfo } from "./profile/types";
export {
  loadConfig,
  loadConfigFile,
  type LoadedConfig,
  type LoadedConfigFile,
  type LoadedWorkspaceConfig,
  type LoadConfigOptions,
  type LoadConfigResult,
} from "./config/config-loader";
export { extractOwnedNamespaces } from "./config/config";
export {
  errorToJson,
  serializeError,
  type ErrorEnvelope,
  type ErrorToJsonOptions,
} from "./errors/error-json";
export { annotateTerminalError, withSourceLocation } from "./ui/github-actions";
export type { ErrorSourceLocation } from "./errors/error-diagnostics";
export { collectWarnings, type CLIWarning, type CollectedWarnings } from "./errors/warnings";
export type { CLIWarningType } from "./errors/warning-types";
export {
  generateUserTypes,
  generateWorkspaceUserTypes,
  type GenerateUserTypesOptions,
  type GenerateUserTypesResult,
  type GenerateWorkspaceUserTypesOptions,
} from "./generate/type-generator";
export {
  loadTailorDBNamespaces,
  type TailorDBNamespaceSelector,
  type LoadTailorDBNamespacesOptions,
  type LoadedTailorDBNamespaces,
} from "./tailordb/tailordb-namespaces";
export {
  // oxlint-disable-next-line typescript/no-deprecated -- only the boolean overload is deprecated
  deployStaticWebsite,
  renderUploadProgress,
  type DeployResult as StaticWebsiteDeployResult,
  type DeployStaticWebsiteOptions,
  type StaticWebsiteDeployProgressEvent,
} from "./staticwebsite/deploy";
export { assertWritable, type AssertWritableOptions } from "./args/readonly-guard";
export { isPluginGeneratedTable } from "#/parser/service/tailordb/type-source";
export { relationKindByType } from "#/parser/service/tailordb/relation";
export type {
  GeneratorResult,
  Plugin,
  PluginAttachment,
  TailorDBNamespaceData,
} from "#/plugin/types";
export type {
  TailorDBType,
  TypeSourceInfoEntry,
  ParsedField,
  OperatorFieldConfig,
  PluginGeneratedTableSource,
} from "#/parser/service/tailordb/types";
export type { Resolver } from "#/types/resolver.generated";
export type { Executor } from "#/types/executor.generated";

export {
  show,
  type ShowOptions,
  type ApplicationInfo,
  type ShowInfo,
  type AIGatewayInfo,
  type ShowStaticWebsiteInfo,
  type ShowOAuth2ClientInfo,
  type ShowSubgraphInfo,
} from "./commands/show";
export {
  remove,
  type RemovedResource,
  type RemoveOptions,
  type RemoveResult,
} from "./commands/remove";
export { analyzeApplication, type AnalyzeApplicationOptions } from "./analysis/analyze";
export type {
  AppGraph,
  GraphEdge,
  GraphNode,
  NodeKind,
  Relation,
  SourceRef,
} from "./analysis/graph";
export {
  createWorkspace,
  type CreateWorkspaceOptions,
  type CreatedWorkspaceInfo,
} from "./workspace/create";
export {
  listWorkspaces,
  listWorkspacesOfUser,
  type ListWorkspacesOfUserOptions,
  type ListWorkspacesOptions,
} from "./workspace/list";
export {
  deleteWorkspace,
  type DeleteWorkspaceOptions,
  type DeleteWorkspaceResult,
} from "./commands/workspace/delete";
export {
  getWorkspace,
  type GetWorkspaceOptions,
  type WorkspaceDetailsWithExpiry,
} from "./commands/workspace/get";
export {
  restoreWorkspace,
  type RestoreWorkspaceOptions,
  type RestoreWorkspaceResult,
} from "./commands/workspace/restore";
export type { WorkspaceInfo, WorkspaceDetails } from "./workspace/transform";
export { listUsers, type ListUsersOptions } from "./commands/workspace/user/list";
export {
  inviteUser,
  type InviteUserOptions,
  type InviteUserResult,
} from "./commands/workspace/user/invite";
export {
  updateUser,
  type UpdateUserOptions,
  type UpdateUserResult,
} from "./commands/workspace/user/update";
export {
  removeUser,
  type RemoveUserOptions,
  type RemoveUserResult,
} from "./commands/workspace/user/remove";
export type { UserInfo } from "./commands/workspace/user/transform";
export { listApps, type ListAppsOptions } from "./commands/workspace/app/list";
export {
  getAppHealth,
  type HealthOptions as GetAppHealthOptions,
} from "./commands/workspace/app/health";
export type { AppInfo, AppHealthInfo } from "./commands/workspace/app/transform";
export { getFunctionRegistry, type GetFunctionRegistryOptions } from "./commands/function/get";
export { runFunctionWatch, type RunFunctionWatchOptions } from "./commands/function/run-watch";
export {
  settleCredentialRefreshes,
  type SettleCredentialRefreshesOptions,
} from "./platform/context";
export type { FunctionRunRecord, FunctionRunWatch, FunctionRunWatchEvent } from "./function/watch";
export {
  listFunctionRegistries,
  type ListFunctionRegistriesOptions,
} from "./commands/function/list";
export type { FunctionRegistryInfo } from "./commands/function/transform";
export {
  listMachineUsers,
  type ListMachineUsersOptions,
  type MachineUserInfo,
} from "./commands/machineuser/list";
export {
  getMachineUserToken,
  type GetMachineUserTokenOptions,
  type MachineUserTokenInfo,
} from "./commands/machineuser/token";
export {
  rotateMachineUserSecret,
  type RotateMachineUserSecretOptions,
  type RotatedMachineUserSecret,
} from "./commands/machineuser/rotate-secret";
export { getOAuth2Client, type GetOAuth2ClientOptions } from "./commands/oauth2client/get";
export { listOAuth2Clients, type ListOAuth2ClientsOptions } from "./commands/oauth2client/list";
export type { OAuth2ClientInfo, OAuth2ClientCredentials } from "./commands/oauth2client/transform";
export {
  rotateIdPClientSecret,
  type RotateIdPClientSecretOptions,
  type RotatedIdPClientSecret,
} from "./commands/idpclient/rotate-secret";
export {
  resyncIdPClientSecret,
  type ResyncIdPClientSecretOptions,
  type ResyncedIdPClientSecret,
} from "./commands/idpclient/resync-secret";
export type { VaultWriteResult } from "./commands/idpclient/vault";
export { listWorkflows, type ListWorkflowsOptions } from "./commands/workflow/list";
export {
  runWorkflowJobAsTemporaryWorkflow,
  type RunWorkflowJobAsTemporaryWorkflowOptions,
  type WorkflowJobRunExecution,
  type WorkflowJobRunProgressEvent,
  type WorkflowJobRunResult,
} from "./commands/workflow/run-job";
export { getWorkflow, type GetWorkflowTypedOptions } from "./workflow/get";
// eslint-disable-next-line local/import-boundaries -- the public entry keeps the type external in the d.ts, so the generated `declare module` narrows it
export type { MachineUserName } from "@tailor-platform/sdk";
export {
  startWorkflow,
  type StartWorkflowTypedOptions,
  type StartWorkflowResultWithWait,
  type WaitOptions,
} from "./workflow/start";
export {
  listWorkflowExecutions,
  getWorkflowExecution,
  type ListWorkflowExecutionsTypedOptions,
  type GetWorkflowExecutionOptions,
  type GetWorkflowExecutionResult,
  type WorkflowExecutionWaitInfo,
  type WorkflowExecutionWaitOptions,
} from "./workflow/executions";
export { waitWorkflowExecution, type WorkflowWaitOutput } from "./commands/workflow/wait";
export type {
  WaitWorkflowExecutionOptions,
  WorkflowWaitProgressEvent,
  WorkflowWaitResult,
} from "./workflow/waiter";
export {
  resumeWorkflow,
  type ResumeWorkflowOptions,
  type ResumeWorkflowResultWithWait,
} from "./commands/workflow/resume";
export type {
  WorkflowListInfo,
  WorkflowInfo,
  WorkflowExecutionInfo,
  WorkflowJobExecutionInfo,
  WorkflowJobExecutionKindInfo,
  WorkflowJobExecutionPositionInfo,
} from "./workflow/transform";
export type { FunctionLogEntryInfo } from "./function/function-execution";
export {
  triggerExecutor,
  type TriggerExecutorTypedOptions,
  type TriggerExecutorResult,
} from "./commands/executor/trigger";
export {
  listExecutorJobs,
  getExecutorJob,
  getExecutorWaitFailureMessage,
  watchExecutorJob,
  type ListExecutorJobsTypedOptions,
  type GetExecutorJobTypedOptions,
  type WatchExecutorJobTypedOptions,
  type ExecutorJobDetailInfo,
  type WatchExecutorJobResult,
} from "./commands/executor/jobs";
export type { ExecutorJobWatchProgressEvent } from "./commands/executor/watch-events";
export { listExecutors, type ListExecutorsOptions } from "./commands/executor/list";
export { getExecutor, type GetExecutorTypedOptions } from "./commands/executor/get";
export {
  listWebhookExecutors,
  type ListWebhookExecutorsOptions,
  type WebhookExecutorInfo,
} from "./commands/executor/webhook";
export type {
  ExecutorJobListInfo,
  ExecutorJobInfo,
  ExecutorJobAttemptInfo,
  ExecutorListInfo,
  ExecutorInfo,
} from "./commands/executor/transform";
export { listSandboxes, type ListSandboxesOptions } from "./commands/sandbox/list";
export { getSandbox, type GetSandboxOptions } from "./commands/sandbox/get";
export {
  listSandboxExecutions,
  getSandboxExecution,
  type ListSandboxExecutionsOptions,
  type GetSandboxExecutionOptions,
} from "./commands/sandbox/executions";
export type { SandboxInfo, SandboxExecutionInfo } from "./commands/sandbox/transform";
export type { SandboxRef } from "./commands/sandbox/resolve";
export { listOrganizations, type ListOrganizationsOptions } from "./commands/organization/list";
export { getOrganization, type GetOrganizationOptions } from "./commands/organization/get";
export { updateOrganization, type UpdateOrganizationOptions } from "./commands/organization/update";
export {
  organizationTree,
  type OrganizationTreeOptions,
  type OrganizationTreeInfo,
  type FolderTreeInfo,
} from "./commands/organization/tree";
export type {
  UserOrganizationInfo,
  OrganizationInfo,
  FolderListInfo,
  FolderInfo,
} from "./commands/organization/transform";
export { listFolders, type ListFoldersOptions } from "./commands/organization/folder/list";
export { getFolder, type GetFolderOptions } from "./commands/organization/folder/get";
export { createFolder, type CreateFolderOptions } from "./commands/organization/folder/create";
export { updateFolder, type UpdateFolderOptions } from "./commands/organization/folder/update";
export {
  deleteFolder,
  type DeleteFolderOptions,
  type DeleteFolderResult,
} from "./commands/organization/folder/delete";
export {
  loadAccessToken,
  loadWorkspaceId,
  type LoadAccessTokenOptions,
  type LoadWorkspaceIdOptions,
} from "./platform/context";
export { apiCall, type ApiCallOptions, type ApiCallResult } from "./commands/api";
export { query, type QueryOptions, type QueryDispatchResult as QueryResult } from "./query";
export {
  truncate,
  type TruncateOptions,
  type TruncateProgressEvent,
  type TruncateResult,
  type TruncatedTable,
} from "./commands/tailordb/truncate";

// Migration exports
export {
  generate as migrateGenerate,
  type GenerateOptions as MigrateGenerateOptions,
  type GenerateResult as MigrateGenerateResult,
  type GeneratedMigration,
  type MigrateGenerateConfirmation,
  type MigrateGenerateProgressEvent,
} from "./commands/tailordb/migrate/generate";
export type {
  FieldDropSpec,
  FieldExpandContractSpec,
  FieldRenameSpec,
  NestedMemberDropSpec,
  NestedMemberRenameSpec,
  TypeDropSpec,
  TypeRenameSpec,
} from "./tailordb/migrate/rename-detection";
export {
  createSnapshotFromLocalTypes,
  reconstructSnapshotFromMigrations,
  compareSnapshots,
  getNextMigrationNumber,
  getLatestMigrationNumber,
  getMigrationFiles,
  compareLocalTypesWithSnapshot,
  type CompareSnapshotsOptions,
  type MigrationFileType,
} from "./tailordb/migrate/snapshot";
export {
  getNamespacesWithMigrations,
  type NamespaceWithMigrations,
} from "./tailordb/migrate/config";
export {
  hasChanges,
  formatMigrationDiff,
  formatDiffSummary,
  type MigrationDiff,
  type BreakingChangeInfo,
  type WarningChangeInfo,
} from "./tailordb/migrate/diff-calculator";
export {
  SCHEMA_FILE_NAME,
  DIFF_FILE_NAME,
  MIGRATE_FILE_NAME,
  MIGRATE_TEST_FILE_NAME,
  MIGRATE_PGLITE_TEST_FILE_NAME,
  DB_TYPES_FILE_NAME,
  DB_PGLITE_SCHEMA_FILE_NAME,
  INITIAL_SCHEMA_NUMBER,
  getMigrationDirPath,
  getMigrationFilePath,
  type SchemaSnapshot,
  type NormalizedSchemaSnapshot,
  type TailorDBSnapshotType,
  type SnapshotFieldConfig,
} from "./tailordb/migrate/snapshot";
export { MIGRATION_LABEL_KEY, type InProgressMigration } from "./tailordb/migrate/types";

// Seed exports
export {
  loadSeedContext,
  type LoadSeedContextOptions,
  type SeedContext,
  type SeedIdpUserContext,
  type SeedNamespaceConfig,
} from "./tailordb/seed-context";
export {
  chunkSeedData,
  type SeedChunk,
  type ChunkSeedDataOptions,
  type SeedData,
} from "./tailordb/seed-chunker";
export {
  bundleSeedScript,
  bundleSeedDumpScript,
  type SeedBundleBuildOptions,
  type SeedBundleResult,
  type SeedDumpBundleResult,
} from "./generate/seed/bundler";
export { buildOptionsOf, type BuildOptionsSource } from "./bundler/build-options";
export type { BuildOptions } from "#/configure/config/types";
export {
  bundleMigrationScriptOfAnyForm as bundleMigrationScript,
  type MigrationBundleResult,
} from "./tailordb/migrate/bundler";
export type { ColumnTypeOptions } from "#/utils/field-column-type";
export type { EffectiveDateDefault } from "#/runtime/types";
export {
  executeScript,
  waitForExecution,
  type ScriptExecutionOptions,
  type ScriptExecutionResult,
  type WaitForExecutionOptions,
  type ScriptInvoker,
  type ExecutionWaitResult,
} from "./function/script-executor";
export {
  assertNoActiveScriptWorkflow,
  withScriptWorkflow,
  type AssertNoActiveScriptWorkflowOptions,
  type RunScript,
  type ScriptWorkflowOptions,
} from "./workflow/script-workflow";
export {
  platformConfigFromEnv,
  // eslint-disable-next-line no-restricted-imports -- public API for SDK users, outside the CLI's deps
  initOperatorClient,
  type OperatorClient,
  type OperatorClientOptions,
  type PlatformClientConfig,
} from "./platform/client";
export type { AuthInvoker } from "@tailor-platform/tailor-proto/auth_resource_pb";
export { CustomDomainStatus } from "@tailor-platform/tailor-proto/staticwebsite_resource_pb";
