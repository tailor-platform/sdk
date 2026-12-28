export interface CLIErrorCodeEntry {
  /** What happened, as one bullet of the error code reference: user-facing Markdown, no remedy. */
  description: string;
  /** Only beta commands, options, or behaviour report the code. */
  beta?: true;
}

export interface RemovedCLIErrorCodeEntry {
  /** What the code meant while it was reported. */
  description: string;
  /** The code reported instead, when the code was renamed. */
  replacedBy?: CLIErrorCode;
}

/**
 * Every `error.code` the CLI reports, sorted by code. `docs/cli/error-codes.md` is generated from it
 * by `pnpm docs:update`.
 */
export const cliErrorCodes = {
  AGENT_INSTRUCTIONS_INVALID: {
    description:
      "`tailor skills agents` found an `AGENTS.md`, `CLAUDE.md`, or `.claude/CLAUDE.md` whose `tailor-sdk` markers are not one `<!-- tailor-sdk:start -->` followed by one `<!-- tailor-sdk:end -->`. `error.context.file` names the file.",
  },
  API_FIELD_VALUE_INVALID: {
    description:
      "a `--field` of `tailor api` sets a boolean field to a value other than `true` or `false`.",
  },
  API_METHOD_UNKNOWN: {
    description:
      "the endpoint given to `tailor api inspect` is not one that `tailor api list` lists.",
  },
  API_OPTIONS_INVALID: {
    description: "`tailor api` was given `--field` with a `--body` that is not a JSON object.",
  },
  API_REQUEST_FAILED: {
    description:
      "the Platform answered a `tailor api` call with an error status. `error.context.status` is the HTTP status, and the message includes the response body.",
  },
  APP_ID_CONFLICT: {
    description:
      "`.github/tailor.lock` records the same app id for two configs, a config's `id` differs from the app id the lock records for that config, or a config's `id` is the one the lock records for another config that still exists.",
    beta: true,
  },
  APP_ID_LOCK_INVALID: {
    description:
      "`.github/tailor.lock` is not valid JSON, has no numeric `version`, or has an invalid `appIds` or `workspaces` section, or `.github` or the lock file is a symbolic link.",
    beta: true,
  },
  APP_ID_LOCK_NOT_FOUND: {
    description:
      "`.github/tailor.lock` no longer exists when `tailor deploy` writes the app ids it resolved from it, for example because it was deleted while the deploy ran.",
    beta: true,
  },
  APP_ID_LOCK_UNREADABLE: {
    description: "`.github/tailor.lock` exists but could not be read.",
    beta: true,
  },
  APP_ID_LOCK_VERSION_UNSUPPORTED: {
    description:
      "`.github/tailor.lock` was written by a newer SDK: its `version` is higher than this SDK reads.",
    beta: true,
  },
  APP_ID_NOT_RECORDED: {
    description:
      "`.github/tailor.lock` records no app id for a config but still records ids for configs that no longer exist, so the config may be one of them moved, and whether it was could not be asked: several configs or entries are involved, the CLI cannot prompt, or a `deploy()` call passed no `confirmAppIdMove` or a `planAppIds()` call no `confirmMove`. A local `tailor deploy` or `deploy()` without `--dry-run` (`dryRun`), `tailor setup ci`, and `tailor setup update` report it when they would assign the config an id.",
    beta: true,
  },
  AUTHORIZATION_CODE_MISSING: {
    description:
      "the OAuth2 callback that `tailor authconnection authorize` received carries no authorization code.",
  },
  AUTHORIZATION_FAILED: {
    description:
      "the OAuth2 callback that `tailor authconnection authorize` received reports an error from the provider. The message includes the error.",
  },
  AUTHORIZATION_STATE_MISMATCH: {
    description:
      "the `state` in the OAuth2 callback that `tailor authconnection authorize` received does not match the one it sent.",
  },
  AUTHORIZATION_TIMEOUT: {
    description: "`tailor authconnection authorize` received no OAuth2 callback within 5 minutes.",
  },
  AUTH_CONFIG_REQUIRED: {
    description:
      "a command needs an Auth service that the deployed application or the config does not have: to resolve a machine user or an OAuth2 client, to list machine users or OAuth2 clients, for an executor's `authAccessToken` trigger, or to run a pending migration's `migrate.ts`. For the trigger and the migration, `tailor deploy` checks the config, and `error.context.file` names it.",
  },
  AUTH_CONNECTION_DELETION_CANCELLED: {
    description:
      "the name entered to confirm `tailor authconnection delete` does not match the auth connection's name.",
  },
  AUTH_CONNECTION_NOT_FOUND: {
    description:
      "the workspace has no auth connection with the name given to `tailor authconnection authorize`, `revoke`, or `delete`.",
  },
  AUTH_CONNECTION_NOT_OAUTH2: {
    description:
      "the auth connection given to `tailor authconnection authorize` is not an OAuth2 connection.",
  },
  AUTH_CONNECTION_REVOCATION_CANCELLED: {
    description:
      "the name entered to confirm `tailor authconnection revoke` does not match the auth connection's name.",
  },
  AUTH_MACHINE_USER_NOT_FOUND: {
    description:
      "an Auth service's `scim.machineUserName` or `hooks.beforeLogin.invoker` names a machine user that the same `defineAuth` does not list in `machineUsers`. `tailor deploy` checks this while planning, so `--dry-run` reports it too. `error.context.authNamespace` names the Auth service, and `error.context.missing` lists each field and the machine user it names.",
  },
  AUTH_NOT_FOUND: {
    description:
      "a machine user or OAuth2 client given as `<auth>/<name>` names an Auth service that the config does not define. `error.context.authNamespaces` lists the Auth services that can be named.",
  },
  AUTH_TOKEN_EXPIRED: {
    description:
      "the saved access token of the selected user has expired and cannot be refreshed, or still is not usable after a refresh. `error.context.profile` names the profile in use, or is `null`.",
  },
  AUTH_TOKEN_NOT_FOUND: {
    description:
      "the CLI has no credentials to call the Platform: `TAILOR_PLATFORM_TOKEN` is not set and neither the selected profile nor the current user has a saved login, or the OS keyring holds no credentials for the saved user.",
  },
  AUTH_TOKEN_REFRESH_FAILED: {
    description:
      "the saved access token of the selected user has expired, and refreshing it failed. `error.context.profile` names the profile in use, or is `null`.",
  },
  AUTH_USER_INFO_FAILED: {
    description:
      "during a browser login with `tailor login`, the Platform answered the request for the logged-in user's information with an error status. `error.context.status` is the HTTP status.",
  },
  AUTH_USER_NOT_FOUND: {
    description:
      "the user that the profile or the current login selects has no saved credentials. `error.context.profile` names the profile in use, or is `null`.",
  },
  CLI_ERROR: {
    description:
      "a plugin rejected its options with a `PluginValidationError` whose `code` is empty.",
  },
  CONFIG_APP_NOT_FOUND: {
    description:
      "the application that `--app` names (`tailor show`, `tailor open`, `tailor query`) is not one the config defines. `error.context.applications` lists the ones it defines.",
  },
  CONFIG_APP_REQUIRED: {
    description:
      "a command that works on one application was not told which one, and the workspace config defines several applications or none, for example `tailor query --engine gql` without `--app`, or `tailor data clone` without `--name`. `error.context.applications` lists the applications the config defines.",
    beta: true,
  },
  CONFIG_ID_INVALID: {
    description:
      "the `id` of a config is not a UUID, or, for a config that no `.github/tailor.lock` governs, a local `tailor deploy` finds it written as something other than a non-empty string literal.",
  },
  CONFIG_ID_REQUIRED_IN_CI: {
    description:
      "`tailor deploy` runs in CI without `TAILOR_CI_ALLOW_ID_INJECTION=true`, `--dry-run` included, and finds no app id for a config: `.github/tailor.lock` records none and the config has no `id`, or, for a config that no lock governs, the config file has no `id` written as a non-empty string literal.",
  },
  CONFIG_ID_UNMANAGEABLE: {
    description:
      "`tailor deploy` cannot read or write the `id` of a config that no `.github/tailor.lock` governs, because the config file calls `defineConfig()` more than once or passes it something other than an inline object literal.",
  },
  CONFIG_INVALID: {
    description:
      "the config file is not valid: its default export is missing or does not match the config schema, a service config, `env` entry, or `plugins` item (including the options of `seedPlugin`) has a value the CLI rejects, or `env` holds a value identified as a credential. The message lists each issue, and `error.context.issues` carries them, each with its path within the export that `error.context.exportName` names (`default` or `plugins`).",
  },
  CONFIG_KIND_UNSUPPORTED: {
    description:
      "the command does not accept a config defined with `defineWorkspace()` or `defineApp()`, such as `tailor remove`.",
    beta: true,
  },
  CONFIG_LOCK_TIMEOUT: {
    description:
      "another `tailor` command kept the saved credentials and profiles locked for longer than the CLI waits for them. `error.context.lockPath` names the lock file.",
  },
  CONFIG_NOT_FOUND: {
    description:
      "no config file was found: there is no `tailor.config.ts` in the current directory or its parents, or the file that `--config` or `TAILOR_CONFIG_PATH` names does not exist. In the latter case, `error.context.file` names it.",
  },
  CONFIG_OUTSIDE_REPOSITORY: {
    description:
      "a config lies outside the directory that holds the `.github/tailor.lock` its app id is recorded in, so the lock cannot key it by a path inside that directory.",
    beta: true,
  },
  CONFLICTING_AGE_FILTER: {
    description: "`tailor workspace prune` was given both `--expired` and `--older-than`.",
  },
  CUSTOM_DOMAIN_REMOVING: {
    description:
      "a custom domain that a static website lists is still being removed in the workspace, for example after it was removed outside the SDK. `error.context.staticWebsiteName` and `error.context.domain` name the site and the domain.",
  },
  CUSTOM_DOMAIN_TRANSFER_INCOMPLETE: {
    description:
      "a custom domain listed with `transferTo` is not on the static website, and the Platform reports no completed transfer of it from this workspace. `error.context.staticWebsiteName` and `error.context.domain` name the site and the domain.",
  },
  CUSTOM_DOMAIN_TRANSFER_IN_FLIGHT: {
    description:
      "a custom domain that is offered for transfer to another workspace is no longer listed on a static website, so the deploy would remove it while the offer is open. `tailor deploy` checks this while planning, so `--dry-run` reports it too. `error.context.domain` and `error.context.targetWorkspaceId` name the domain and the workspace it is offered to.",
  },
  CUSTOM_DOMAIN_TRANSFER_SAME_RUN: {
    description:
      "one `tailor deploy` both offers a custom domain for transfer (`transferTo`) and adds the same domain to a static website. `tailor deploy` checks this while planning, so `--dry-run` reports it too. `error.context.domain` names the domain.",
  },
  DATA_CLONE_CANCELLED: { description: "the `tailor data clone` confirmation was declined." },
  DATA_CLONE_FAILED: {
    description:
      "the Platform reports that the data clone failed, while `tailor data clone` or `tailor data operation get --wait` waits for it. The message includes the Platform's error.",
  },
  DATA_CLONE_NOT_FOUND: {
    description:
      "when `tailor data clone` starts the clone, the Platform reports that a workspace or the application to clone was not found. The message is the Platform's.",
  },
  DATA_CLONE_PRECONDITION_FAILED: {
    description:
      "the Platform rejects the clone that `tailor data clone` starts because a precondition does not hold: both workspaces in the same region with the same namespaces and a matching TailorDB schema, and a target that is empty for every copy type in scope. The message is the Platform's.",
  },
  DATA_CLONE_SAME_WORKSPACE: {
    description:
      "`tailor data clone` was given the same workspace as source (`--from`) and target (`--to`).",
  },
  DATA_CLONE_TARGET_APPLICATION_NOT_FOUND: {
    description:
      "the Platform reports no application with the name to clone in the target workspace (`--to`) of `tailor data clone`.",
  },
  DATA_CLONE_UNAVAILABLE: {
    description:
      "the Platform reports that application data clone is not enabled, when `tailor data clone` starts the clone.",
  },
  DEFINITION_EXPORT_INVALID: {
    description:
      "a file exports a definition under an export the CLI does not read: an HTTP adapter or a workflow under a named export, or a workflow job as the default export. `error.context.kind` names the kind of definition and `error.context.exportName` the export.",
  },
  DEFINITION_INVALID: {
    description:
      "a resolver, executor, TailorDB type, HTTP adapter, workflow, or workflow job definition fails validation, or so does a resolver that a plugin generates. The message lists each issue, and `error.context.issues` carries them; `error.context.kind` names the kind of definition.",
  },
  DEFINITION_NAME_DUPLICATE: {
    description:
      'two or more definitions of one kind share a name: TailorDB types, resolvers in one namespace, executors, workflow jobs, HTTP adapters, IdPs, static websites, or AI Gateways. `error.context.kind` identifies the kind, and `error.context.duplicates` lists each duplicated name and its definitions, including `file` and `exportName` when available. For IdPs, static websites, and AI Gateways, each definition also has a `path` array identifying the config entry, such as `["staticWebsites", 2]`.',
  },
  DEPLOYED_HOOK_FAILED: {
    description:
      "after `tailor deploy`, or `deploy()` from `@tailor-platform/sdk/cli`, applied the resources, a plugin's `onDeployed` hook failed, including by returning `outputs` that are not a plain object of JSON values, the deployed information passed to the hooks could not be loaded, or the deploy's signal stopped the hooks, which `deploy()` reports as a `deployAborted` warning. The applied resources stay applied, and the error lists the hooks that did not run.",
  },
  DEPLOYED_HOOK_OUTPUTS_INVALID: {
    description:
      "the `outputs` that a plugin's `onDeployed` hook returned are not a plain object whose values are only strings, finite numbers, booleans, `null`, arrays, and plain objects.",
  },
  DEPLOY_CANCELLED: {
    description:
      "a confirmation that `tailor deploy` asked before applying was declined, or the `confirm` callback of `deploy()` returned false: to reset migration checkpoints, to continue without configs recorded as depending on the deploy, to take over or re-tag resources that another application, a workspace config, or no SDK config manages, or to delete resources.",
  },
  DEPLOY_CONFIG_REQUIRED: {
    description:
      "the config list of `tailor deploy` or `deploy()`, from `configPath` / `--config` or `TAILOR_CONFIG_PATH`, is empty or has an empty entry.",
  },
  DEPLOY_CONFIRMATION_REQUIRED: {
    description:
      "the plan of `deploy()` needs a confirmation (the entries of its `confirmations`) and the call passed neither a `confirm` callback nor the deprecated `yes: true`. `error.context.confirmations` lists them. Nothing they cover was applied, but when `env` references the URL of a static website the deploy creates, its secret manager, static website, AI gateway, IdP, and auth resources may already have been applied.",
  },
  DEPLOY_DUPLICATE_RESOURCE_NAME: {
    description:
      "the configs of one `tailor deploy` define a name more than once where the workspace holds one resource per name, such as an application, executor, workflow, static website, or service namespace, or the BigQuery dataset of a TailorDB replication destination; with `--build-only`, the names of function bundles are checked instead. `error.context.duplicates` lists each name with its `resourceType` and `configPaths`.",
  },
  DEPLOY_FUNCTION_CODE_UNREADABLE: {
    description:
      "`tailor deploy` with pending TailorDB migrations could not read the current code of a function it updates, which it puts back when a migration fails, so it stopped before it changed any function or table. `error.context.function` names the function. Secrets, static websites, AI Gateways, IdPs, and Auth services may already have been applied.",
    beta: true,
  },
  DEPLOY_LABEL_LIMIT_EXCEEDED: {
    description:
      "the Platform rejected the labels that `tailor deploy` wrote to an application because the application would hold more labels than the Platform allows, counting its `metadata` entries and the labels kept from earlier deploys. The rest of the deploy was applied. `error.context.applications` lists each rejected application.",
  },
  DEPLOY_LOCK_HELD: {
    description:
      "another run holds the workspace's deploy lock, so the command stopped before changing anything. `error.context.holder`, when the lock could be read, tells who holds it, for what, and until when.",
  },
  DEPLOY_LOCK_LOST: {
    description:
      "the command lost the workspace's deploy lock while it ran, because it could not renew the lock in time or someone released it, and stopped changing the workspace. What it had changed until then stays. `error.context.error`, when present, is the error the command ended with after that.",
  },
  DEPLOY_LOCK_NOT_CURRENT: {
    description:
      "the lock ID given to `tailor workspace lock release` is not the one of the workspace's current deploy lock, so nothing was released.",
  },
  DEPLOY_LOCK_RELEASE_CANCELLED: {
    description: "the `tailor workspace lock release` confirmation was declined.",
  },
  DEPLOY_METADATA_RECOVERY_FAILED: {
    description:
      "applying resources in `tailor deploy` failed, and saving the deployment metadata of the resources it had already changed failed too. `error.context.apply` and `error.context.recovery` hold the two errors, each with its own code and recovery information.",
  },
  DEPLOY_ONLY_CLI_IMPORT: {
    description:
      "code that runs on the Platform, such as a resolver or an auth hook, uses `@tailor-platform/sdk/cli`, which works only where the CLI runs. Commands that bundle functions report it, such as `tailor deploy` and `tailor function run`. `error.context.files` lists the files that import it.",
  },
  DEPLOY_OPTIONS_CONFLICT: {
    description:
      "`deploy()` from `@tailor-platform/sdk/cli` was given the deprecated `yes: true` together with `confirm`.",
  },
  DEPLOY_OTHER_CONFIG_RESOURCES: {
    description:
      "`tailor deploy` of a `defineApp()` config would take over resources that another config deployed, or delete applications it does not deploy, which another `defineApp()` or `defineWorkspace()` config may own. `tailor deploy` checks this while planning, so `--dry-run` reports it too. `error.context.takenOverApplications` and `error.context.deletedApplications` list them.",
    beta: true,
  },
  DEPLOY_PLAN_STALE: {
    description:
      "the migration files, the pending migrations, a checkpoint reset, or the tables to delete changed after `tailor deploy` planned the deploy, for example because another deploy moved a checkpoint. `tailor tailordb migration test` reports it when the migration files changed after it planned its deploy.",
    beta: true,
  },
  DEPLOY_RESOURCE_NAMESPACE_AMBIGUOUS: {
    description:
      "an executor's trigger names a TailorDB table or resolver without a `namespace`, and several namespaces define it: namespaces of the config, or namespaces of other configs in the same `tailor deploy` that the config declares `external`. `error.context.namespaces` lists them.",
  },
  DEPLOY_RESOURCE_NAMESPACE_UNDECLARED: {
    description:
      "an executor triggers on a TailorDB table or resolver that only another config in the same `tailor deploy` defines, in a namespace that the executor's config does not declare `external`. `error.context.namespaces` lists the namespaces that define it.",
  },
  DEPLOY_RESOURCE_NOT_FOUND: {
    description:
      "an executor's trigger names a TailorDB table or resolver that the namespace its `namespace` option names does not define, or that no namespace the config can reach defines. `error.context.executor` names the executor and `error.context.resource` the table or resolver.",
  },
  DEPLOY_RESULT_LOAD_FAILED: {
    description:
      "`tailor deploy` with `--json`, or `deploy()` from `@tailor-platform/sdk/cli`, applied the resources but could not load the deployed application information for its result. `error.context.workspaceId` names the workspace the resources were applied to.",
  },
  DEPLOY_VALIDATION_FAILED: {
    description:
      "`tailor deploy` found values that the Platform would reject and stopped before applying anything; it checks this while planning, so `--dry-run` reports it too. `error.context.issues` lists every rejected value across the configs of the run, each with its `application`, `resourceType`, `name`, `action` (`create`, `update`, or `replace`), `fieldPath`, and `message`. `resourceType` is a resource type id such as `idp.client`, and `fieldPath` is a dotted field path in the request sent to the Platform, such as `tailordb_type.name`; the IdP email-domain check uses the config field path `userAuthPolicy.allowedEmailDomains` instead.",
  },
  DEPLOY_WORKSPACE_CONFIG_WITH_OTHERS: {
    description:
      "the `--config` of `tailor deploy` names a config defined with `defineWorkspace()` or `defineApp()` together with other configs. `error.context.configPath` names the workspace config.",
    beta: true,
  },
  DIRECTORY_NOT_FOUND: {
    description:
      "the directory to publish to a static website does not exist or is not a directory: the `--dir` of `tailor staticwebsite deploy` or the `distDir` of `deployStaticWebsite()`, or the directory a plugin's `onDeployed` hook passes to `publish`.",
  },
  EDITOR_FAILED: {
    description:
      "the editor that `tailor query --edit` opens, from `VISUAL` or `EDITOR`, could not be started or exited with a non-zero code. When it exited with a non-zero code, `error.context.exitCode` holds the code.",
  },
  EMPTY_SCOPE: {
    description:
      "`tailor workspace prune` was given `--organization-root` or `--folder-id` with an empty value, for example from an unset environment variable.",
  },
  EVENT_SUBSCRIPTION_OWNER_NOT_FOUND: {
    description:
      "an executor's trigger subscribes to the events of a TailorDB type, resolver, IdP, or workflow that no config in the `tailor deploy` run defines. `error.context.executor` names the executor and `error.context.file` its file. `tailor deploy` checks this while planning, so `--dry-run` reports it too.",
  },
  EVENT_SUBSCRIPTION_OWNER_UNRECORDED: {
    description:
      "an enabled executor subscribes to the events of a resource that another config in the `tailor deploy` run owns, so the deploy turns on event publishing for that resource, but the subscriber's config has no `id`, or an `id` that is not a lowercase UUID, to record the dependency under. This applies only when the owning config does not set the resource's publishing option itself, and `--dry-run` does not check it.",
  },
  EXECUTOR_APP_NAME_AMBIGUOUS: {
    description:
      "an executor's `graphql` operation sets no `appName`, and the workspace config deploys several applications. `error.context.executor` names the executor and `error.context.available` lists the applications.",
    beta: true,
  },
  EXECUTOR_APP_NAME_REQUIRED: {
    description:
      "an executor's `graphql` operation sets no `appName`, and the workspace config deploys no application. `error.context.executor` names the executor.",
    beta: true,
  },
  EXECUTOR_ARGUMENT_INVALID: {
    description:
      "the Platform reports an invalid argument in the request that `tailor executor trigger` sends to trigger the executor; the message carries the Platform's reason.",
  },
  EXECUTOR_AUTH_AMBIGUOUS: {
    description:
      "an executor's `authAccessToken*Trigger()` sets no `auth`, and the workspace config defines several Auth services. `error.context.executor` names the executor and `error.context.available` lists the Auth services.",
    beta: true,
  },
  EXECUTOR_AUTH_NOT_FOUND: {
    description:
      "the `auth` of an executor's `authAccessToken*Trigger()` names an Auth service that the executor's config does not define or reference. `error.context.auth` holds the name and `error.context.available` the Auth services the config uses.",
  },
  EXECUTOR_DATA_INVALID: {
    description: "the `--data` given to `tailor executor trigger` is not valid JSON.",
  },
  EXECUTOR_IDP_AMBIGUOUS: {
    description:
      "an executor's `idpUser*Trigger()` sets no `idp`, and the executor's config defines or references several IdPs. `error.context.executor` names the executor and `error.context.available` lists the IdPs.",
  },
  EXECUTOR_IDP_NOT_FOUND: {
    description:
      "the `idp` of an executor's `idpUser*Trigger()` names an IdP that neither the executor's config nor any other config in the `tailor deploy` run defines or references. `error.context.idp` holds the name and `error.context.available` the IdPs found.",
  },
  EXECUTOR_IDP_REQUIRED: {
    description:
      "an executor has an `idpUser*Trigger()`, but its config defines or references no IdP. `error.context.executor` names the executor and `error.context.file` the config.",
  },
  EXECUTOR_JOB_FAILED: {
    description:
      "the executor job that `tailor executor trigger --wait` or `tailor executor jobs --wait` waited for ended with status `FAILED` or `CANCELED`. `error.context.jobId` and `error.context.status` identify the job and its status.",
  },
  EXECUTOR_JOB_NOT_FOUND: {
    description:
      "the Platform reports no job with that ID for the executor, when `tailor executor jobs` reads or waits for a job, or `tailor executor trigger --wait` waits for the job it started.",
  },
  EXECUTOR_NOT_FOUND: {
    description:
      "the Platform reports no executor with the given name in the workspace (`tailor executor get`, `tailor executor jobs`, `tailor executor trigger`).",
  },
  EXECUTOR_STATUS_INVALID: {
    description:
      "the `--status` given to `tailor executor jobs` is not one of the executor job statuses.",
  },
  EXECUTOR_TRIGGER_OPTIONS_INVALID: {
    description:
      "`tailor executor trigger` was given `--data` or `--header` for an executor with a schedule trigger; those options apply only to an incoming webhook trigger.",
  },
  EXECUTOR_TRIGGER_UNSUPPORTED: {
    description:
      "the executor cannot be triggered as requested: `tailor executor trigger` was given an executor with an event trigger, which cannot be triggered manually, or `triggerExecutor` from `@tailor-platform/sdk/cli` was passed `payload` or `headers` for an executor whose trigger is not `incomingWebhook`.",
  },
  EXECUTOR_WAIT_TIMEOUT: {
    description:
      "the executor job that `tailor executor trigger --wait` or `tailor executor jobs --wait` waited for, or the workflow or function execution the job started, did not finish within `--timeout`. `error.context.jobId` and `error.context.status` give the job and its last status.",
  },
  FILE_NOT_FOUND: {
    description:
      "the file given to `tailor function run` or `tailor workflow run`, or its `--arg-file`, does not exist.",
  },
  FOLDER_DELETION_CANCELLED: {
    description: "the `tailor organization folder delete` confirmation was declined.",
  },
  FOLDER_NOT_FOUND: {
    description:
      "the Platform reports no folder with the `--folder-id` in the organization (`tailor organization folder get`, `tailor organization folder delete`).",
  },
  FORBIDDEN_RUNTIME_GLOBAL: {
    description:
      "a bundled resolver, executor, workflow job, or auth before-login hook references a Node-only global, such as `process`, `Buffer`, or `require`, that the Platform runtime does not define: from the project's own code, or from an installed package that `buildOptions.allowedRuntimeGlobals` does not allow it for. For an installed package, `error.context.packages` lists the globals each package references.",
  },
  FRONTEND_SITE_DUPLICATE: {
    description:
      "`frontendPlugin()` selects a site more than once. `error.context.pluginId` identifies the plugin, and `error.context.duplicates` lists each duplicated `name` with its zero-based argument `indices`.",
    beta: true,
  },
  FUNCTION_ARG_FILE_UNREADABLE: {
    description:
      "the `--arg-file` of `tailor function run` could not be read for a reason other than its absence, such as missing read permission or the path being a directory. A file that does not exist is reported as `FILE_NOT_FOUND`.",
  },
  FUNCTION_ARG_INVALID: {
    description:
      "the `--arg` given to `tailor function run`, or the content of its `--arg-file`, is not valid JSON.",
  },
  FUNCTION_EXECUTION_CANCELED: {
    description:
      "the executor job that `tailor executor trigger --wait` or `tailor executor jobs --wait` waited for finished, but the function execution it started was canceled. `error.context.functionExecutionId` names the execution.",
  },
  FUNCTION_EXECUTION_FAILED: {
    description:
      "the executor job that `tailor executor trigger --wait` or `tailor executor jobs --wait` waited for finished, but the function execution it started failed. `error.context.functionExecutionId` names the execution.",
  },
  FUNCTION_EXECUTION_NOT_FOUND: {
    description:
      "the Platform reports no function execution with the ID given to `tailor function logs`, or with the ID of an execution the CLI started and is waiting for, such as in `tailor function run` or `tailor query`.",
  },
  FUNCTION_EXECUTION_TIMEOUT: {
    description:
      "the execution that `tailor function logs --follow` followed did not finish within `--timeout`.",
  },
  FUNCTION_LOGS_OPTIONS_INVALID: {
    description:
      "`tailor function logs` was given `--follow` or `--severity` without an execution ID, or `--follow` with a `--timeout` longer than 2147483647 ms (about 24 days).",
  },
  FUNCTION_NOT_FOUND: {
    description:
      "the Platform reports no function registry with the name given to `tailor function get`.",
  },
  FUNCTION_RUN_OPTIONS_CONFLICT: {
    description:
      "`tailor function run` was given options that cannot be combined: `--arg` with `--arg-file`, `--async` with `--watch` or `--name`, or `--timeout` or `--interval` without `--async`.",
  },
  FUNCTION_RUN_OUTCOME_UNAVAILABLE: {
    description:
      "`tailor function run --async` started the run, but could not read its execution to the end: the Platform reported no such execution, or reading it failed. `error.context.runId` and `error.context.executionId` identify the run.",
  },
  FUNCTION_RUN_WAIT_TIMEOUT: {
    description:
      "`tailor function run --async` stopped waiting at `--timeout` while the function is still running. `error.context.runId` and `error.context.executionId` identify the run.",
  },
  FUNCTION_TYPE_UNDETECTED: {
    description:
      "the file given to `tailor function run` exports none of the functions it runs: a resolver, an executor with a `function` or `jobFunction` operation, a workflow job, a default-exported function, or a function exported as `main`.",
  },
  GENERATED_TYPES_NOT_FOUND: {
    description:
      "`tailor tailordb migration script --with-test` was run for a migration that has a `migrate.ts` but no `db.ts`, which the tests import.",
    beta: true,
  },
  GENERATED_TYPES_NOT_OWNED: {
    description:
      "`tailor function scaffold` would overwrite a `db.ts` in the script's directory that it did not generate.",
  },
  HTTP_ADAPTER_ASYNC_UNSUPPORTED: {
    description:
      "an HTTP adapter's `input` handler or `output` function is `async`, or its bundled script contains `async`/`await`, for example from an imported helper. `error.context.name` names the adapter.",
  },
  HTTP_ADAPTER_BUNDLE_TOO_LARGE: {
    description:
      "the bundled `input` or `output` script of an HTTP adapter is larger than 256 KB (262,144 bytes). `error.context` gives the adapter's `name`, the script's `kind` and `byteLength`, and `limitBytes`.",
  },
  HTTP_ADAPTER_MULTIPLE_APPLICATIONS: {
    description:
      "a workspace config defines HTTP adapters, but its `apps` lists no application or more than one. `error.context.applications` lists them.",
    beta: true,
  },
  HTTP_ADAPTER_NODE_IMPORT_UNSUPPORTED: {
    description:
      "an HTTP adapter's code, including the modules it imports, imports a Node.js built-in module such as `fs` or `crypto`. `error.context.name` names the adapter and `error.context.specifier` the import.",
  },
  IDP_CLIENT_AMBIGUOUS: {
    description:
      "an IdP client given by name alone to `tailor idpclient rotate-secret` or `tailor idpclient resync-secret` is defined in several IdP services of the config. `error.context.idpClient` holds the name and `error.context.idpNamespaces` the IdP services that define it.",
  },
  IDP_CLIENT_INVALID: {
    description:
      "an IdP client given to `tailor idpclient rotate-secret` or `tailor idpclient resync-secret` is neither `<name>` nor `<idp>/<name>`. `error.context.idpClient` holds the value.",
  },
  IDP_CLIENT_NOT_FOUND: {
    description:
      "the IdP client that `tailor idpclient rotate-secret` or `tailor idpclient resync-secret` works on does not exist: none of the config's IdP services defines a client given by name alone, or the Platform reports no client with that name in the IdP service. `error.context.idpClient` holds the client's name.",
  },
  IDP_CLIENT_SECRET_ROTATION_CANCELLED: {
    description:
      "the name entered at the `tailor idpclient rotate-secret` confirmation did not match the IdP client's name.",
  },
  IDP_CLIENT_SECRET_ROTATION_UNCERTAIN: {
    description:
      "`tailor idpclient rotate-secret` failed in a way that may still have replaced the IdP client's secret. `error.context.idpNamespace` and `error.context.idpClient` name the client.",
  },
  IDP_CLIENT_SECRET_UNSETTLED: {
    description:
      "the IdP client's secret kept changing while `tailor idpclient rotate-secret` or `tailor idpclient resync-secret` wrote it to the client's vault, as when another rotation of the same client runs. `error.context.idpNamespace` and `error.context.idpClient` name the client.",
  },
  IDP_CLIENT_VAULT_AMBIGUOUS: {
    description:
      "the vault that `tailor deploy` creates for the IdP client has the same name as the vault of another IdP client, so `tailor idpclient rotate-secret` or `tailor idpclient resync-secret` does not write it. `error.context.sharedWith` lists the other clients.",
  },
  IDP_CLIENT_VAULT_NAME_MISMATCH: {
    description:
      "the `--vault-name` given to `tailor idpclient rotate-secret` or `tailor idpclient resync-secret` is not the vault `tailor deploy` creates for the IdP client. `error.context.vaultName` holds the value.",
  },
  IDP_CLIENT_VAULT_NOT_FOUND: {
    description:
      "`tailor idpclient resync-secret` found no vault created by `tailor deploy` for the IdP client. `error.context.idpNamespace` and `error.context.idpClient` name the client.",
  },
  IDP_CLIENT_VAULT_SYNC_UNVERIFIED: {
    description:
      "`tailor idpclient rotate-secret` or `tailor idpclient resync-secret` wrote the IdP client's secret to its vault, but could not read the client's secret again to confirm the vault still matches it. `error.context.idpNamespace` and `error.context.idpClient` name the client.",
  },
  IDP_CLIENT_VAULT_UNREFERENCED: {
    description:
      "a vault with the name `tailor deploy` gives the IdP client's vault exists, but no Auth service's built-in IdP reads the client's secret from it, and `--vault-name` does not name it. `error.context.vaultName` holds the vault's name.",
  },
  IDP_CLIENT_VAULT_UPDATE_FAILED: {
    description:
      "`tailor idpclient rotate-secret` rotated the IdP client's secret, but writing the new secret to the client's vault failed. `error.context.idpNamespace` and `error.context.idpClient` name the client.",
  },
  IDP_CONFIG_REQUIRED: {
    description:
      "an IdP client is given by name alone to `tailor idpclient rotate-secret` or `tailor idpclient resync-secret`, and the config file defines no IdP service to find it in.",
  },
  IDP_NOT_FOUND: {
    description:
      "while `tailor deploy` applies an Auth service whose `idProvider` is a built-in IdP (`idp.provider()`), the Platform reports no IdP with that name, or no client with that name in it.",
  },
  IDP_RETURN_ORIGIN_UNRESOLVED: {
    description:
      "while `tailor deploy` applies an IdP, an entry of its `userAuthPolicy.allowedReturnOrigins` that names a static website as `<name>:url` could not be resolved to the website's URL.",
  },
  INIT_FAILED: {
    description:
      "the package manager's `create @tailor-platform/sdk` that `tailor init` runs exited with a nonzero code or was terminated by a signal. `error.context.exitCode` or `error.context.signal` says which.",
  },
  INIT_SPAWN_FAILED: {
    description:
      "`tailor init` could not start the package manager (npm, yarn, pnpm, or bun) to run `create @tailor-platform/sdk`. `error.context.command` names the package manager.",
  },
  INTERACTIVE_PROMPT_REQUIRED: {
    description:
      "the command needed to ask a question but cannot prompt, because JSON output is on, it runs in CI, or stdin or stdout is not a terminal.",
  },
  INVALID_ARGUMENTS: {
    description:
      "the command line could not be parsed: it names an unknown option or subcommand, or an option value, including one set through its environment variable, fails validation. A file given to `--env-file` that does not exist is reported the same way, with `error.context.file` naming it.",
  },
  INVALID_NAME_PATTERN: {
    description:
      "a `--name` pattern given to `tailor workspace prune` is not a valid regular expression.",
  },
  INVALID_SQL: {
    description:
      "the SQL given to `tailor query` cannot be parsed, by the CLI before it runs the query or by the Platform.",
  },
  INVOKER_AUTH_NOT_FOUND: {
    description:
      "the Auth service of a resolver's or executor's `invoker` (the one it names, or the config's for a string `invoker`) does not exist in the workspace, and no config in the `tailor deploy` run defines it. `error.context.authNamespace` holds its name.",
  },
  INVOKER_AUTH_REQUIRED: {
    description:
      "a resolver or executor gives its `invoker` as a machine user name only, but its config defines or references no Auth service. `error.context.invoker` holds the name.",
  },
  INVOKER_MACHINE_USER_AMBIGUOUS: {
    description:
      "a resolver's or executor's string `invoker` names a machine user that several Auth services of the workspace config define. `error.context.authNamespaces` lists them.",
    beta: true,
  },
  INVOKER_MACHINE_USER_NOT_FOUND: {
    description:
      "the machine user that a resolver's or executor's `invoker` names is not among the machine users of its Auth service: those a config in the `tailor deploy` run lists for it, or else those in the workspace. With a string `invoker` in a workspace config with several Auth services, none of them defines it. `error.context.machineUsers` lists the machine users that do exist.",
  },
  KEYRING_READ_FAILED: {
    description: "reading a saved user's credentials from the OS keyring failed.",
  },
  KYSELY_TYPE_PLUGIN_INVALID: {
    description:
      "`tailor function scaffold` found `kyselyTypePlugin` configured with neither `distPath` nor `contentMapper: true`, so it cannot tell where the script imports `getDB()` from.",
    beta: true,
  },
  LOGIN_AUTHORIZATION_URL_FAILED: {
    description:
      "`tailor login` could not prepare the authorization URL that its browser login opens.",
  },
  LOGIN_CALLBACK_INVALID: {
    description:
      "during the browser login of `tailor login`, the local callback server received a request for a path other than `/callback`.",
  },
  LOGIN_TIMEOUT: {
    description: "the browser login of `tailor login` did not complete within 5 minutes.",
  },
  MACHINE_USER_AMBIGUOUS: {
    description:
      "a machine user name is defined in several Auth services of a workspace config: a bare name given with `--machine-user`, `TAILOR_PLATFORM_MACHINE_USER_NAME`, or a profile, or the machine user selected to run a pending migration's `migrate.ts`. `error.context.machineUsers` lists each name with the Auth services that define it, and in the migration case `error.context.file` names the config.",
    beta: true,
  },
  MACHINE_USER_INVALID: {
    description:
      "a machine user value, such as one given with `--machine-user`, `TAILOR_PLATFORM_MACHINE_USER_NAME`, or a profile, is neither `<name>` nor `<auth>/<name>`. `error.context.machineUser` holds the value.",
  },
  MACHINE_USER_NAME_EMPTY: {
    description:
      "the machine user name given on the command line, such as with `--machine-user`, is an empty string.",
  },
  MACHINE_USER_NOT_FOUND: {
    description:
      "the selected machine user does not exist: the config's Auth services do not define the machine user that a command runs as, or the Platform reports no machine user with that name. When a pending migration has a `migrate.ts`, the machine user selected to run it is not defined in auth, and `error.context.file` names the config.",
  },
  MACHINE_USER_REQUIRED: {
    description:
      "no machine user is selected to run as. `tailor query`, `tailor function run`, `tailor workflow run`, `tailor workflow start`, and `tailor machineuser token` got none from an option or argument, `TAILOR_PLATFORM_MACHINE_USER_NAME`, or the profile, and for `function run` and `workflow run` the config does not have exactly one Auth service with a machine user to run as by default. When a pending migration has a `migrate.ts`, no machine user is selected to run the scripts of its namespace, for example because a workspace config with several Auth services sets no `migration.machineUser`, and `error.context.file` names the config.",
  },
  MACHINE_USER_SECRET_ROTATION_CANCELLED: {
    description:
      "the name entered at the `tailor machineuser rotate-secret` confirmation did not match the machine user's name.",
  },
  MACHINE_USER_SECRET_ROTATION_UNCERTAIN: {
    description:
      "`tailor machineuser rotate-secret` failed in a way that may still have replaced the machine user's secret. `error.context.authNamespace` and `error.context.machineUser` name the machine user.",
  },
  MACHINE_USER_TOKEN_APP_NOT_FOUND: {
    description:
      "with a workspace config, `tailor machineuser token` found no application in `apps` that uses the machine user's Auth service. `error.context.authNamespace` names the Auth service.",
    beta: true,
  },
  MACHINE_USER_TOKEN_FAILED: {
    description:
      "the application's token endpoint answered the request for a machine user's access token with an error status (`tailor machineuser token`, `tailor query --engine gql`). `error.context.status` holds the HTTP status.",
  },
  METADATA_LABEL_LIMIT_EXCEEDED: {
    description:
      "a resource holds more labels than the Platform allows even without the labels that name the applications of a `defineWorkspace()` or `defineApp()` config listing it, so `tailor deploy`, or a `tailor tailordb migration` command that updates a namespace's migration labels, could not write its labels. `error.context.resourceType` and `error.context.name` identify the resource.",
    beta: true,
  },
  MIGRATION_ASSERTION_SCRIPT_INVALID: {
    description: "the `--assert` path given to `tailor tailordb migration test` is not a file.",
    beta: true,
  },
  MIGRATION_ASSERTION_SCRIPT_NOT_FOUND: {
    description: "the `--assert` script given to `tailor tailordb migration test` does not exist.",
    beta: true,
  },
  MIGRATION_BASELINE_NOT_FOUND: {
    description:
      "a namespace's migrations directory has no `0000/schema.json`, so its schema cannot be rebuilt from the migration files.",
    beta: true,
  },
  MIGRATION_CHECKPOINT_CONFLICT: {
    description:
      "a namespace's checkpoint or migration history changed while the deploy ran, for example because another deploy moved it.",
    beta: true,
  },
  MIGRATION_CHECKPOINT_UNKNOWN: {
    description:
      "the workspace's checkpoint is not in the local migration history: it is past the latest local migration, or it belongs to another migration history. `tailor deploy` checks this while planning, so `--dry-run` reports it too. `error.context.namespaces` lists each namespace with its `remoteCheckpoint`, `localLatestMigration`, and `historyIdMismatch`, which is `true` when the checkpoint belongs to another migration history, and `replacedLatestMigration` when it fell behind before `tailor tailordb migration rebaseline` ran.",
    beta: true,
  },
  MIGRATION_CHECKPOINT_UNVERIFIED: {
    description:
      "the deploy could not read a namespace's checkpoint to confirm that it had not changed.",
    beta: true,
  },
  MIGRATION_CONFIG_NOT_FOUND: {
    description: "no TailorDB namespace in the config has `migration` configured.",
    beta: true,
  },
  MIGRATION_DIRECTORY_CONFLICT: {
    description:
      "two or more TailorDB namespaces use the same migrations directory. `error.context.conflicts` lists each shared directory with the namespaces that use it.",
    beta: true,
  },
  MIGRATION_DROP_FLAG_INVALID: {
    description:
      "a `--drop` value of `tailor tailordb migration generate` is not in the form `Table`, `Table.field`, or `Table.field.member`. `migrateGenerate()` takes `drops` as objects and reports a malformed one as `OPTIONS_INVALID`.",
    beta: true,
  },
  MIGRATION_EXECUTION_ACTIVE: {
    description:
      "a run of a TailorDB migration that an earlier deploy started is still active in the workspace, so `tailor deploy`, `tailor remove`, or `tailor tailordb migration sync`, `resolve`, `rebaseline`, or `test` stopped before changing anything. `--lock-wait-timeout`, or `lockWaitTimeout` in the programmatic API, makes them wait for it. `error.context.namespace` and `error.context.migrationNumber` name the migration, and `error.context.executionId` the run, when it is known.",
    beta: true,
  },
  MIGRATION_EXPAND_CONTRACT_FLAG_INVALID: {
    description:
      "an `--expand-contract` value of `tailor tailordb migration generate` is not in the form `Table.field`. `migrateGenerate()` takes `expandContracts` as objects and reports a malformed one as `OPTIONS_INVALID`.",
    beta: true,
  },
  MIGRATION_EXPAND_CONTRACT_INELIGIBLE: {
    description:
      "an `--expand-contract` value of `tailor tailordb migration generate`, or an `expandContracts` entry of `migrateGenerate()`, names a field whose change cannot be carried through a temporary field, for example because another schema feature references the field. The message gives the reason for each, naming the field as `Table.field`.",
    beta: true,
  },
  MIGRATION_EXPAND_CONTRACT_NAME_UNAVAILABLE: {
    description:
      "`tailor tailordb migration generate` could not name the temporary field that carries a converted field's values: every candidate name is already used in the table or longer than the field name limit.",
    beta: true,
  },
  MIGRATION_EXPAND_CONTRACT_UNMATCHED: {
    description:
      "an `--expand-contract` value of `tailor tailordb migration generate`, or an `expandContracts` entry of `migrateGenerate()`, names no field whose type or array-ness changed. The message names each as `Table.field`.",
    beta: true,
  },
  MIGRATION_FAILED: {
    description:
      "a migration's script failed, and `tailor deploy` rolled the migration back to the previous checkpoint. `error.context.namespace` and `error.context.migrationNumber` name the migration, unless the error carries `error.context.restoration`.",
    beta: true,
  },
  MIGRATION_FILES_INVALID: {
    description:
      "a namespace's migrations directory does not form a valid history: a migration number is missing, `0000` has no `schema.json` or has a `diff.json`, or a later migration has a `schema.json` or no `diff.json`.",
    beta: true,
  },
  MIGRATION_FILE_EXISTS: {
    description:
      "a migration file that the command is about to write already exists, such as a file of the new migration that `tailor tailordb migration generate` creates.",
    beta: true,
  },
  MIGRATION_FILE_INVALID: {
    description:
      "a `schema.json` or `diff.json` migration file is not valid JSON or does not have the expected structure.",
    beta: true,
  },
  MIGRATION_FILE_VERSION_UNSUPPORTED: {
    description: "a migration file uses a format version that this SDK version does not support.",
    beta: true,
  },
  MIGRATION_FLAG_UNMATCHED: {
    description:
      "a `--rename` or `--drop` value of `tailor tailordb migration generate`, or a `renames` or `drops` entry of `migrateGenerate()`, matches no change in any namespace: the field, table, or nested member it names was not removed, or, for a rename, the new one was not added. The message names each in the notation of `--rename` and `--drop`.",
    beta: true,
  },
  MIGRATION_GENERATE_CANCELLED: {
    description:
      "the `--init` confirmation of `tailor tailordb migration generate`, or the `init` confirmation `migrateGenerate()` asks through `confirm`, was declined, so no migration files were deleted.",
    beta: true,
  },
  MIGRATION_GENERATE_CONFIRMATION_REQUIRED: {
    description:
      "`migrateGenerate()` was called without `confirm` when it needed a confirmation: `init` deleting existing migration directories, or the breaking changes of a namespace. Nothing was written; `error.context.confirmations` lists the confirmations it needed.",
    beta: true,
  },
  MIGRATION_GENERATE_OPTIONS_CONFLICT: {
    description:
      "the options of `tailor tailordb migration generate` or `migrateGenerate()` conflict: `--rename`, `--drop`, or `--expand-contract` (`renames`, `drops`, or `expandContracts`) with `--init` or `--data-only` (`init` or `dataOnly`), `--init` with `--data-only`, `--namespace` (`namespace`) without `--data-only` or `--init`, or `--init --namespace` for a namespace whose migrations directory contains that of another namespace.",
    beta: true,
  },
  MIGRATION_HISTORY_INVALID: {
    description:
      "a schema of the migration history could not be rebuilt from the migration files: the schema before or after a pending migration that `tailor deploy` applies, or the schema before the migration that `tailor tailordb migration script` adds a script to.",
    beta: true,
  },
  MIGRATION_HISTORY_MISMATCH: {
    description:
      "`tailor tailordb migration rebaseline`, `sync`, or `resolve` found that replaying the local migration files does not reproduce the current local table definitions.",
    beta: true,
  },
  MIGRATION_HISTORY_NOT_FOUND: {
    description: "`tailor tailordb migration rebaseline` found no migrations for the namespace.",
    beta: true,
  },
  MIGRATION_IN_PROGRESS: {
    description:
      "`tailor tailordb migration rebaseline`, `sync`, or `test` found a migration in progress in the namespace: steps that a deploy partially applied, a script run that an earlier deploy did not settle, or an in-progress record that cannot be read.",
    beta: true,
  },
  MIGRATION_IN_PROGRESS_CONFLICT: {
    description:
      "a namespace whose checkpoint `tailor deploy` would reset to `0000` after a re-baseline records a readable in-progress migration, even one its checkpoint already passed.",
    beta: true,
  },
  MIGRATION_IN_PROGRESS_INVALID: {
    description:
      "the migration that the namespace records as in progress cannot be read, is not the next pending migration, or has a `migrate.ts` that no longer exports `steps` although some of its steps ran.",
    beta: true,
  },
  MIGRATION_LOCAL_DEFINITIONS_FAILED: {
    description:
      "with `--no-schema-check`, `tailor deploy` could not apply a local table definition that the pending migrations do not include after the migrations completed. `error.context.namespace` and `error.context.table` name the table.",
    beta: true,
  },
  MIGRATION_MAINTENANCE_MODE_RECORDED: {
    description:
      "`tailor tailordb migration rebaseline` found that the namespace records tables a deploy left in maintenance mode.",
    beta: true,
  },
  MIGRATION_NAMESPACE_NOT_DEPLOYED: {
    description:
      "`tailor tailordb migration sync` or `resolve` found that the namespace does not exist in the workspace.",
    beta: true,
  },
  MIGRATION_NAMESPACE_REQUIRED: {
    description:
      "the config has more than one TailorDB namespace with migrations configured, and a command that works on one namespace was not given `--namespace`: `tailor tailordb migration script`, `sync`, `resolve`, `rebaseline`, or `generate --data-only` (or `migrateGenerate()` with `dataOnly` and no `namespace`). `error.context.namespaces` lists the namespaces.",
    beta: true,
  },
  MIGRATION_NOT_FOUND: {
    description:
      "a migration is not in the local migration files: the one given to `tailor tailordb migration sync` or `script`, or the one whose schema `tailor tailordb migration resolve` would apply.",
    beta: true,
  },
  MIGRATION_NUMBER_EXHAUSTED: {
    description:
      "a namespace has no migration number left for what `tailor tailordb migration generate` would write: it has reached `9999`, the last number, or a field type conversion needs two numbers and only one is left. `error.context.namespaces` lists the namespaces.",
    beta: true,
  },
  MIGRATION_NUMBER_INVALID: {
    description:
      "the migration number given to `tailor tailordb migration script` or `sync` is neither a 4-digit number such as `0001` nor an integer from 0 to 9999.",
    beta: true,
  },
  MIGRATION_OUTCOME_UNKNOWN: {
    description:
      "`tailor deploy` could not confirm whether a migration's script started or finished, or found that an earlier run of the script may still be running. `error.context.namespace` and `error.context.migrationNumber` name the migration, unless the error carries `error.context.restoration`.",
    beta: true,
  },
  MIGRATION_OUTCOME_UNSETTLED: {
    description:
      "the namespace records a run of a migration's script that an earlier `tailor deploy` did not settle, for example because it could not confirm whether the script finished. `error.context.runStatus` says how the run stands.",
    beta: true,
  },
  MIGRATION_PARTIALLY_APPLIED: {
    description:
      "a migration stopped partway and stays in progress, so `tailor deploy` did not roll its schema back: a migration whose `migrate.ts` exports `steps` failed after some of its steps may have been applied, could not be confirmed to have started, or found an earlier run of itself still running; the run of such a migration that an earlier deploy started, and that the deploy waited for, failed or was canceled, and `migrate.ts` does not set `onFailure` to `rollback`; the deploy lost track of such a migration's run while it waited, as when `deploy()`'s `signal` aborts; `deploy()`'s `signal` aborted before the deploy started or resumed the run of such a migration that an earlier deploy left in progress; or the deploy could not clear the in-progress record of a failed migration. `error.context.namespace` and `error.context.migrationNumber` name the migration, unless the error carries `error.context.restoration`.",
    beta: true,
  },
  MIGRATION_PGLITE_SCHEMA_UNSUPPORTED: {
    description:
      "`tailor tailordb migration script --with-test` needs a `db.pglite.ts` for the migration's PGlite test and could not generate it from the migration's schema.",
    beta: true,
  },
  MIGRATION_REMOTE_DRIFT: {
    description:
      "the workspace's tables differ from the schema that the namespace's migration checkpoint, or the migration it records as in progress, gives them. `tailor deploy` checks this while planning, so `--dry-run` reports it too. `error.context.namespaces` lists each namespace that differs with its `remoteMigrationNumber` and `drifts`, as `tailor tailordb migration validate --json` prints them, and `checkpointUnset: true` when the namespace has tables but no checkpoint.",
    beta: true,
  },
  MIGRATION_RENAME_DROP_CONFLICT: {
    description:
      "a `--rename` and a `--drop` of `tailor tailordb migration generate`, or a `renames` and a `drops` entry of `migrateGenerate()`, name the same field, table, or nested member.",
    beta: true,
  },
  MIGRATION_RENAME_FLAG_INVALID: {
    description:
      "a `--rename` value of `tailor tailordb migration generate` is not in the form `OldTable:NewTable`, `Table.oldField:newField`, or `Table.field.oldMember:newMember`, or its old and new names are the same. `migrateGenerate()` takes `renames` as objects: one in none of their shapes, or with an empty name or path, gets `OPTIONS_INVALID`, and one whose old and new names are the same matches no change (`MIGRATION_FLAG_UNMATCHED`).",
    beta: true,
  },
  MIGRATION_RENAME_INVALID: {
    description:
      "a rename that `tailor tailordb migration generate` or `migrateGenerate()` would record, from `--rename` (`renames`) or a confirmation at the command's prompt, is not valid: a field, table, or nested member appears in more than one rename, the old name is not removed or the new name not added between the previous and the current schema, or the two are not rename-compatible.",
    beta: true,
  },
  MIGRATION_RENAME_UNRESOLVED: {
    description:
      "`tailor tailordb migration generate` could not prompt (with `--yes` or without a terminal), or `migrateGenerate()` ran, and found a removed field, table, or nested member that may have been renamed to an added one, which no `--rename` or `--drop` (a `renames` or `drops` entry) settles. `error.context.candidates` lists them, naming each removed item as `Table.field`, `Table`, or `Table.field.member`.",
    beta: true,
  },
  MIGRATION_RESOLVE_CANCELLED: {
    description: "the `tailor tailordb migration resolve` confirmation was declined.",
    beta: true,
  },
  MIGRATION_RESOLVE_DIRECTION_REQUIRED: {
    description:
      "`tailor tailordb migration resolve` was not given exactly one of `--rollback`, `--complete`, and `--maintenance`.",
    beta: true,
  },
  MIGRATION_RESOLVE_HISTORY_MISMATCH: {
    description:
      "`tailor tailordb migration resolve` found that the namespace records a migration history ID different from that of the local migration files, or one that cannot be read.",
    beta: true,
  },
  MIGRATION_RESOLVE_MAINTENANCE_CLEANUP_PENDING: {
    description:
      "with `tailor tailordb migration resolve --maintenance`, a table that the committed migration removes is not deleted yet.",
    beta: true,
  },
  MIGRATION_RESOLVE_MAINTENANCE_DRIFT: {
    description:
      "with `tailor tailordb migration resolve --maintenance`, a table differs from the checkpoint in more than maintenance mode; the command prints the difference.",
    beta: true,
  },
  MIGRATION_RESOLVE_MAINTENANCE_INTERRUPTED: {
    description:
      "with `tailor tailordb migration resolve --maintenance`, a deploy left the pre-migration schema of the next migration in place before it recorded that migration as in progress.",
    beta: true,
  },
  MIGRATION_RESOLVE_MAINTENANCE_IN_PROGRESS: {
    description:
      "`tailor tailordb migration resolve --maintenance` found a migration in progress in the namespace.",
    beta: true,
  },
  MIGRATION_RESOLVE_MAINTENANCE_UNVERIFIED: {
    description:
      "with `tailor tailordb migration resolve --maintenance`, the tables could not be compared with the checkpoint, for example because the local migration files do not reach it.",
    beta: true,
  },
  MIGRATION_RESOLVE_NO_IN_PROGRESS: {
    description:
      "`tailor tailordb migration resolve` found nothing to settle: no migration is in progress in the namespace, and with `--rollback`, no interrupted deploy left the pre-migration schema of a migration either.",
    beta: true,
  },
  MIGRATION_RESOLVE_NO_MAINTENANCE_RECORD: {
    description:
      "`tailor tailordb migration resolve --maintenance` found no record of tables left in maintenance mode at the namespace's current checkpoint.",
    beta: true,
  },
  MIGRATION_RESOLVE_RECORD_INVALID: {
    description:
      "`tailor tailordb migration resolve` found that the migration the namespace records as in progress is not the one after its checkpoint.",
    beta: true,
  },
  MIGRATION_RESOLVE_RECORD_UNREADABLE: {
    description:
      "`tailor tailordb migration resolve` found that the namespace's in-progress record cannot be read.",
    beta: true,
  },
  MIGRATION_RESOLVE_STATE_CHANGED: {
    description:
      "the namespace's checkpoint, migration history ID, in-progress record, or maintenance mode record changed while `tailor tailordb migration resolve` was running.",
    beta: true,
  },
  MIGRATION_RESTORE_FAILED: {
    description:
      "`tailor deploy` could not restore the settings of some tables, such as their maintenance mode, after the migrations. `error.context.unrestored` lists those tables by namespace. When a migration had already failed, the deploy reports that failure instead and puts this error in its `error.context.restoration`.",
    beta: true,
  },
  MIGRATION_ROLLED_BACK: {
    description:
      'a migration whose `migrate.ts` exports `steps` and `onFailure = "rollback"` failed, and `tailor deploy` rolled it back to the previous checkpoint. `error.context.namespace` and `error.context.migrationNumber` name the migration, unless the error carries `error.context.restoration`.',
    beta: true,
  },
  MIGRATION_SCHEMA_CHANGES_PENDING: {
    description:
      "`tailor tailordb migration generate --data-only`, or `migrateGenerate()` with `dataOnly`, found that the namespace's local table definitions have changes that no migration file records.",
    beta: true,
  },
  MIGRATION_SCHEMA_CHECK_FAILED: {
    description:
      "the local table definitions have changes that no migration file records. `tailor deploy` checks this while planning, so `--dry-run` reports it too. `error.context.namespaces` lists each namespace with the changes as `diff`, as `tailor tailordb migration validate --json` prints them, or with `snapshotMissing: true` when it has no migration files yet.",
    beta: true,
  },
  MIGRATION_SCRIPT_BUNDLE_FAILED: {
    description:
      "a pending migration's `migrate.ts` could not be bundled. `error.context.namespace` and `error.context.migrationNumber` name the migration.",
    beta: true,
  },
  MIGRATION_SCRIPT_EXISTS: {
    description:
      "`tailor tailordb migration script` found that the migration already has a `migrate.ts`, when recording `--no-script` or when adding a script without `--with-test`.",
    beta: true,
  },
  MIGRATION_SCRIPT_INVALID: {
    description:
      "a migration's `migrate.ts` cannot be parsed, exports neither `main` nor `steps`, or has a `steps` or `onFailure` export that is not valid. `tailor deploy` checks the scripts of pending migrations, and `tailor tailordb migration script --with-test` the existing script of the migration it adds tests to.",
    beta: true,
  },
  MIGRATION_SCRIPT_NOT_ALLOWED: {
    description:
      "`tailor tailordb migration script` was given migration `0000`, the initial schema snapshot, which cannot have a migration script.",
    beta: true,
  },
  MIGRATION_SCRIPT_NOT_REQUIRED: {
    description:
      "`tailor tailordb migration script --no-script` was run for a migration that neither requires a script nor has data-loss warnings, so there is nothing to acknowledge.",
    beta: true,
  },
  MIGRATION_SCRIPT_OPTIONS_CONFLICT: {
    description:
      "the options of `tailor tailordb migration script` conflict: `--with-test` with `--no-script`, or `--reason` without `--no-script`.",
    beta: true,
  },
  MIGRATION_SCRIPT_REASON_REQUIRED: {
    description:
      "`tailor tailordb migration script --no-script` was given no `--reason`, or one that is empty.",
    beta: true,
  },
  MIGRATION_SCRIPT_REQUIRED: {
    description:
      "a pending migration requires a `migrate.ts`, and it has neither one nor a recorded `--no-script` acknowledgment. `tailor deploy` checks this while planning, so `--dry-run` reports it too.",
    beta: true,
  },
  MIGRATION_SCRIPT_REVIEW_REQUIRED: {
    description:
      "a pending migration's `migrate.ts` still has a `TODO()` call or review marker that the generated script left.",
    beta: true,
  },
  MIGRATION_SCRIPT_SKIP_CONFLICT: {
    description:
      "a pending migration has both a `migrate.ts` and a recorded `--no-script` acknowledgment.",
    beta: true,
  },
  MIGRATION_SCRIPT_SKIP_EXISTS: {
    description:
      "`tailor tailordb migration script --no-script` found that the migration already records a `--no-script` acknowledgment.",
    beta: true,
  },
  MIGRATION_SKIP_STEPS_FORMAT_INVALID: {
    description:
      "a `--migration-skip-steps` entry of `tailor deploy` or `tailor tailordb migration validate` is not in the form `<namespace>/<step>`. `error.context.entry` holds the entry.",
    beta: true,
  },
  MIGRATION_SKIP_STEPS_INVALID: {
    description:
      "a `--migration-skip-steps` entry of `tailor deploy` or `tailor tailordb migration validate` names a namespace that the config does not define or that has no partially applied multi-step migration, or a step that is not in the migration, whose migration's earlier run is no longer available, or that did not succeed in the earlier run. `error.context.namespace` names the namespace.",
    beta: true,
  },
  MIGRATION_SKIP_STEPS_UNVERIFIED: {
    description:
      "the step results of the earlier run could not be read, so the steps passed to `--migration-skip-steps` could not be checked.",
    beta: true,
  },
  MIGRATION_START_UNCONFIRMED: {
    description:
      "`tailor deploy` could not confirm whether the run of a migration whose `migrate.ts` exports `steps` started. The deploy reports this as `MIGRATION_PARTIALLY_APPLIED`.",
    beta: true,
  },
  MIGRATION_STATUS_FAILED: {
    description:
      "`tailor tailordb migration status` could not report at least one namespace, for example because its migration files are invalid, its migration history differs from the workspace's, its checkpoint is past the latest local migration, or the workspace's migration state could not be read. The output still lists every namespace, with the error of each one that failed.",
    beta: true,
  },
  MIGRATION_SYNC_CANCELLED: {
    description: "the `tailor tailordb migration sync` confirmation was declined.",
    beta: true,
  },
  MIGRATION_SYNC_HISTORY_MISMATCH: {
    description:
      "the namespace in the workspace records a different migration history ID from the local migration files, or one that cannot be read, and `tailor tailordb migration sync` was run without `--force`.",
    beta: true,
  },
  MIGRATION_TEST_ASSERTION_FAILED: {
    description:
      "the `--assert` script of `tailor tailordb migration test` failed in the target workspace.",
    beta: true,
  },
  MIGRATION_TEST_ASSERT_NAMESPACE_REQUIRED: {
    description:
      "`tailor tailordb migration test` was given `--assert` without `--assert-namespace`, and the pending migrations span several namespaces.",
    beta: true,
  },
  MIGRATION_TEST_CLONE_FAILED: {
    description:
      "with `--data clone`, the Platform reports that cloning the source workspace's data into the target workspace failed. The message includes the error the Platform reported.",
    beta: true,
  },
  MIGRATION_TEST_CLONE_TIMEOUT: {
    description:
      "with `--data clone`, cloning the source workspace's data did not finish within `--clone-timeout` (30 minutes by default). `error.context` names the clone's `operationId`, `sourceWorkspaceId`, and `targetWorkspaceId`.",
    beta: true,
  },
  MIGRATION_TEST_CLONE_UNAVAILABLE: {
    description:
      "with `--data clone`, the Platform reports that it does not support cloning application data.",
    beta: true,
  },
  MIGRATION_TEST_CLONE_UNSUPPORTED: {
    description:
      "with `--data clone`, a workspace config does not deploy exactly one application, or that application does not list every namespace with pending migrations; `error.context` then lists the `applications` and the `pendingNamespaces`. Or the source workspace has tables to clone that the `sdk-keep` label protects and the migration history does not have; `error.context.resources` then lists each one.",
    beta: true,
  },
  MIGRATION_TEST_EXISTS: {
    description:
      "`tailor tailordb migration script --with-test` found nothing to add: the migration already has `migrate.ts` and every test file the command writes (`migrate.test.ts`, `db.pglite.ts`, and, when `@electric-sql/pglite` is installed, `migrate.pglite.test.ts`), and it records no `--no-script` acknowledgment to clear.",
    beta: true,
  },
  MIGRATION_TEST_NO_PENDING_MIGRATIONS: {
    description:
      "the source workspace has no pending migration in any namespace, or the namespace given to `--assert-namespace` has none.",
    beta: true,
  },
  MIGRATION_TEST_OPTIONS_INVALID: {
    description:
      "the options of `tailor tailordb migration test` conflict or do not match the workspaces, for example `--keep-ttl` without `--keep`, `--clone-timeout` without `--data clone` or longer than 2147483647 ms (about 24 days), `--target-workspace-id` without `--yes` or with `--keep`, `--assert-namespace` without `--assert`, a `--folder-id` that is not in the organization the temporary workspace would be created in, or an `--organization-id` or `--folder-id` that does not match the target workspace.",
    beta: true,
  },
  MIGRATION_TEST_REGION_MISMATCH: {
    description:
      "with `--data clone` and `--target-workspace-id`, the target workspace is in a different region from the source workspace.",
    beta: true,
  },
  MIGRATION_TEST_SEED_FAILED: {
    description:
      "with `--data seed` (the default), the script that loads the seed data into the target workspace failed or reported a failure for a namespace.",
    beta: true,
  },
  MIGRATION_TEST_SNAPSHOT_INVALID: {
    description:
      "the migration schemas that `tailor tailordb migration test` deploys to the target workspace name a TailorDB namespace that the config does not define.",
    beta: true,
  },
  MIGRATION_TEST_SOURCE_CHANGED: {
    description:
      "with `--data clone`, the source workspace changed between preparing the test and cloning its data: a namespace's tables or checkpoint no longer match what the test prepared.",
    beta: true,
  },
  MIGRATION_TEST_SOURCE_CHECKPOINT_MISSING: {
    description: "a namespace with migrations has not been deployed to the source workspace.",
    beta: true,
  },
  MIGRATION_TEST_SOURCE_CLEANUP_PENDING: {
    description:
      "a source namespace still has tables that the migration at its checkpoint removed.",
    beta: true,
  },
  MIGRATION_TEST_SOURCE_INVALID: {
    description:
      "a source namespace's tables do not match its checkpoint (or, without a checkpoint, `0000`), or its checkpoint is not in the local migration history: it is past the latest local migration, or it belongs to another migration history.",
    beta: true,
  },
  MIGRATION_TEST_SOURCE_REPAIR_PENDING: {
    description:
      "a source namespace's checkpoint is waiting for the reset to `0000` that a deploy applies after a re-baseline. When a namespace waiting for that reset also records a migration in progress, `tailor tailordb migration test` reports the error that deploy stops with instead.",
    beta: true,
  },
  MIGRATION_TEST_TARGET_INVALID: {
    description:
      "`--target-workspace-id` of `tailor tailordb migration test` names the source workspace.",
    beta: true,
  },
  MIGRATION_TEST_WORKSPACE_CLEANUP_FAILED: {
    description:
      "`tailor tailordb migration test` passed, but deleting the temporary workspace it created failed.",
    beta: true,
  },
  MIGRATION_UNSUPPORTED_SCHEMA_CHANGE: {
    description:
      "`tailor tailordb migration generate` or `migrateGenerate()` found a field change that a migration cannot apply and that `--expand-contract` (`expandContracts`) does not cover, such as a change between a single value and an array, or a type change that cannot be made in place. The message lists each table, field, and reason; `error.context` carries them with the fields `--expand-contract` can convert.",
    beta: true,
  },
  MIGRATION_VALIDATE_OPTIONS_CONFLICT: {
    description:
      "`tailor tailordb migration validate` was given `--namespace` and a `--migration-skip-steps` entry for another namespace. `error.context` names that entry's `namespace` and its `requested` steps.",
    beta: true,
  },
  MIGRATION_VALIDATION_FAILED: {
    description:
      "`tailor tailordb migration validate` found a problem in at least one namespace. Its result lists the problems of each namespace, including those in the migration files and those `tailor deploy` would stop on.",
    beta: true,
  },
  MISSING_AGE_FILTER: {
    description: "`tailor workspace prune` was given neither `--older-than` nor `--expired`.",
  },
  MISSING_NAME_FILTER: {
    description: "`tailor workspace prune` was given `--older-than` without any `--name`.",
  },
  NAMESPACE_REQUIRED: {
    description:
      "a name given without its namespace, such as a machine user to `tailor machineuser rotate-secret` or an IdP client to `tailor idpclient rotate-secret`, needs a config file to resolve its namespace, and none was found. `error.context.name` holds the name.",
  },
  NOTIFICATION_NOT_FOUND: {
    description:
      "the Platform returns no notification for one or more of the IDs given to `tailor notification read` or `tailor notification dismiss`: such a notification is not addressed to the logged-in user, or it has expired, been revoked, or been dismissed. `tailor notification read` shows the notifications it found before it reports the rest.",
  },
  NOT_AUTHENTICATED: {
    description:
      "`tailor auth status` found no usable credentials: `TAILOR_PLATFORM_TOKEN` is not set, and the profile's user (or the current user) is not logged in, or its saved token cannot be read or has expired without a refresh token. The command prints the status before it reports the error.",
  },
  OAUTH2_CLIENT_AMBIGUOUS: {
    description:
      "the OAuth2 client name given to `tailor oauth2client get` without an Auth service is defined in several Auth services of a workspace config. `error.context.oauth2Clients` lists the name with the Auth services that define it.",
    beta: true,
  },
  OAUTH2_CLIENT_INVALID: {
    description:
      "the OAuth2 client given to `tailor oauth2client get` is neither a name nor `<auth>/<name>`. `error.context.oauth2Client` holds the value.",
  },
  OAUTH2_CLIENT_NOT_FOUND: {
    description:
      "the OAuth2 client given to `tailor oauth2client get` was not found: the Auth service it names does not define it in the config, no Auth service of a workspace config defines it, or the Platform reports no OAuth2 client with that name. `error.context.oauth2Client` names it.",
  },
  OIDC_DISCOVERY_FAILED: {
    description:
      "`tailor authconnection authorize` could not fetch the OpenID Connect discovery document (`/.well-known/openid-configuration` under the connection's provider URL): the request failed, or the provider answered with an error status. The command fetches it only for a connection with no authorization URL.",
  },
  OPTIONS_INVALID: {
    description:
      "an option value fails a check that the command makes after reading the command line, for example a `--workspace-id`, `--organization-id`, or `--folder-id` that is not a UUID; functions of the programmatic API (`@tailor-platform/sdk/cli`) report it for invalid options too. The message lists each problem, and `error.context.issues` holds them.",
  },
  ORGANIZATION_NOT_FOUND: {
    description:
      "the organization given to `tailor organization get`, or to `--organization-id` of `tailor organization tree`, was not found: the Platform returns no organization for `get`, and `tree` does not find it among the logged-in user's organizations.",
  },
  PLATFORM_CONFIG_INVALID: {
    description:
      "the CLI's own config file, `~/.config/tailor-platform/config.yaml` (under `XDG_CONFIG_HOME` when it is set), which stores logged-in users and profiles, is not valid YAML or does not match any config format this SDK reads. `error.context.file` names the file; for a YAML syntax error at a known position, `error.context.line` and `error.context.column` give it.",
  },
  PLATFORM_CONFIG_VERSION_UNSUPPORTED: {
    description:
      "the CLI's own config file, `~/.config/tailor-platform/config.yaml` (under `XDG_CONFIG_HOME` when it is set), uses a format version newer than this SDK supports. `error.context` has the file's `version`, the `supportedVersion`, and the `minSdkVersion` the file records, or `null`.",
  },
  PLUGIN_COMMAND_FAILED: {
    description:
      "a command that a plugin's `onDeployed` hook ran with `ctx.exec` exited with a non-zero code or was stopped by a signal. The message names the command, its working directory, and the exit code, followed by the last lines of its stderr when the output is captured. When the hook awaits the command and does not handle the error, `tailor deploy` reports the hook as failed with `DEPLOYED_HOOK_FAILED`.",
    beta: true,
  },
  PLUGIN_COMMAND_START_FAILED: {
    description:
      "a command that a plugin's `onDeployed` hook ran with `ctx.exec` could not be started, for example because its working directory does not exist. When the hook awaits the command and does not handle the error, `tailor deploy` reports the hook as failed with `DEPLOYED_HOOK_FAILED`.",
    beta: true,
  },
  PLUGIN_CONTEXT_FIELD_AMBIGUOUS: {
    description:
      "a plugin hook read a context field that holds a single value while the config has several: `auth` in a generation-time hook with several Auth services, or `application` in an `onDeployed` hook with several applications. `error.context` names the `field`, its `candidates`, and the `replacement` fields that hold them all. `tailor generate` reports it in `error.context.failures` of `PLUGIN_GENERATION_FAILED`, and `tailor deploy` reports the hook as failed with `DEPLOYED_HOOK_FAILED`.",
    beta: true,
  },
  PLUGIN_CONTEXT_FIELD_UNAVAILABLE: {
    description:
      "an `onDeployed` hook read `application` from its context, but the config deploys no application. `error.context.field` names the field and `error.context.replacement` the fields to read instead. `tailor deploy` reports the hook as failed with `DEPLOYED_HOOK_FAILED`.",
    beta: true,
  },
  PLUGIN_EXECUTOR_NAME_DUPLICATE: {
    description:
      "plugins generate two executors with the same name. `error.context` names the `executor` and the `plugins` and `namespaces` that generate it.",
    beta: true,
  },
  PLUGIN_EXECUTOR_NAME_INVALID: {
    description:
      "a plugin generates an executor whose name yields no file name: the name, or its part after the last `/`, is empty or only an extension, such as `.ts`.",
    beta: true,
  },
  PLUGIN_GENERATION_FAILED: {
    description:
      "the `onTailorDBReady`, `onResolverReady`, or `onExecutorReady` hook of one or more plugins failed during `tailor generate`. `error.context.hook` names the hook, and `error.context.failures` lists each failing plugin's ID (`plugin`) and its `error`; plugins that succeeded are not listed.",
    beta: true,
  },
  PLUGIN_IMPORT_UNRESOLVED: {
    description:
      "an executor that a plugin generates imports a relative path in its `resolve()`, and the plugin's `importPath`, a package name, cannot be resolved from the directory of `tailor.config.ts`.",
    beta: true,
  },
  PLUGIN_NAMESPACE_HOOK_FAILED: {
    description:
      "a plugin's `onTailorDBNamespaceLoaded` hook (or the deprecated `onNamespaceLoaded`) threw for a TailorDB namespace. `error.context.pluginId` and `error.context.namespace` name them.",
    beta: true,
  },
  PLUGIN_RESOLVER_INVALID: {
    description:
      "a resolver that a plugin hook returns cannot be turned into code: its `body` is not valid JavaScript, a field function refers to names outside itself, or a field holds a value that cannot be written as code, such as a symbol. `error.context` names the `pluginId`, `namespace`, and `resolverName`.",
    beta: true,
  },
  PLUGIN_RESOLVER_NAMESPACE_EXTERNAL: {
    description:
      "a plugin generates resolvers into a resolver namespace that the config declares `external`. `error.context` names the `pluginId` and `namespace`.",
    beta: true,
  },
  PLUGIN_RESOLVER_NAMESPACE_UNDECLARED: {
    description:
      "plugins generate resolvers into resolver namespaces that a workspace config does not declare under `resolver`. `error.context.namespaces` lists each namespace with the `pluginIds` that generate into it.",
    beta: true,
  },
  PLUGIN_RESOLVE_INVALID: {
    description:
      'the `resolve()` of an executor that a plugin generates does not return a dynamic `import()` of a module path, such as `async () => await import("./executors/on-create")`.',
    beta: true,
  },
  PLUGIN_TABLE_INVALID: {
    description:
      "a table that a plugin generates or extends fails TailorDB table validation, or a table that a plugin generates calls `.replication()`. Commands that load TailorDB tables, such as `tailor generate` and `tailor deploy`, report it. `error.context.namespace` names the namespace, and `error.context.issues` lists the problems.",
    beta: true,
  },
  PLUGIN_TABLE_NAME_DUPLICATE: {
    description:
      "plugins generate two tables with the same name in one TailorDB namespace. The message names the plugin, kind, and source table of each.",
    beta: true,
  },
  PROFILE_EXISTS: {
    description:
      "a profile with the given name already exists: the name given to `tailor profile create`, or `--profile-name` of `tailor workspace create`.",
  },
  PROFILE_MACHINE_USER_OVERRIDE_DENIED: {
    description:
      "the active profile pins a machine user and denies overriding it (`--machine-user-override deny`), but an option or `TAILOR_PLATFORM_MACHINE_USER_NAME` names a different machine user.",
  },
  PROFILE_NOT_FOUND: {
    description:
      "the profile named by `--profile` or `TAILOR_PLATFORM_PROFILE`, or the profile that `tailor profile update` or `tailor profile delete` names, is not among the saved profiles.",
  },
  PROFILE_OPTIONS_INVALID: {
    description:
      'the options of `tailor profile create`, `createProfile()`, or `tailor profile update` are invalid: `--machine-user-override deny` (`machineUserOverride: "deny"`) would leave the profile without a machine user, or, for `create`, `--permission` (`permission`) is not `write` or `read`, or a platform or console URL is not a URL.',
  },
  PROFILE_READONLY: {
    description:
      "the active profile, from `--profile` or `TAILOR_PLATFORM_PROFILE`, is read-only (`--permission read`), and the command would change Platform resources, for example by deploying or by creating, updating, or deleting a resource.",
  },
  PROFILE_UPDATE_EMPTY: { description: "`tailor profile update` was given no property to change." },
  PROFILE_USER_MISMATCH: {
    description:
      "`tailor login` with a profile authenticated a different user from the one the profile is configured for; the authenticated user is saved anyway. `error.context` names the `profile`, its `configuredUser`, and the `authenticatedUser`.",
  },
  PROFILE_WORKSPACE_CONFLICT: {
    description:
      "the profile passed with `--profile` (`profile`) is for another workspace than `TAILOR_PLATFORM_WORKSPACE_ID` names, and `--workspace-id` (`workspaceId`) does not choose one. A profile from `TAILOR_PLATFORM_PROFILE` does not cause it: the workspace ID variable takes precedence. `error.context` names the `profile`, its `profileWorkspaceId`, the `variableWorkspaceId`, and the `envFile` that holds that value, if one was loaded.",
  },
  PROTECTED_RESOURCE_CONFLICT: {
    description:
      "the config declares a resource that the `sdk-keep` label protects, or a pending TailorDB migration or `tailor tailordb migration sync` / `resolve` would change one, so the command stopped before it changed anything. `error.context.resources` lists each one. `tailor deploy` checks this while planning, so `--dry-run` reports it too, and `--yes` does not approve it.",
  },
  PROTECTED_RESOURCE_PARENT_DELETED: {
    description:
      "the command would delete a resource that contains one the `sdk-keep` label protects, such as a vault with a protected secret, so it stopped before it changed anything. `error.context.resources` lists each resource it would delete, with the protected ones under `contains`.",
  },
  PRUNE_CANCELLED: {
    description:
      "the `tailor workspace prune` confirmation was declined, so no workspace was deleted.",
  },
  PRUNE_INCOMPLETE: {
    description:
      "`tailor workspace prune` could not delete one or more of the workspaces it selected; it deleted the others. With JSON output, the result lists the failures under `failed`.",
  },
  PRUNE_LIMIT_EXCEEDED: {
    description:
      "more workspaces matched the filters of `tailor workspace prune` than `--limit` allows, so the command deleted none.",
  },
  PUBLISH_EVENTS_CONFLICT: {
    description:
      "a TailorDB table, resolver, IdP, workflow, or workflow job sets `publishEvents: false`, or an Auth service sets `publishSessionEvents: false`, but an enabled executor in the same deploy has a trigger that needs its events. `error.context.trigger` names the trigger kind. `tailor deploy` checks this while planning, so `--dry-run` reports it too.",
  },
  QUERY_EXECUTION_FAILED: {
    description:
      "the query that `tailor query` ran in the workspace failed. The message is the error the run reported; a failure the CLI recognizes is reported under its own code instead, such as `INVALID_SQL`, `MACHINE_USER_NOT_FOUND`, or `QUERY_SCHEMA_LOAD_FAILED`.",
  },
  QUERY_INPUT_REQUIRED: {
    description:
      "`tailor query` needs an interactive terminal, for the REPL (neither `--query` nor `--file` given) or for `--edit`, but stdin or stdout is not a terminal.",
  },
  QUERY_MACHINE_USER_AUTH_MISMATCH: {
    description:
      "the machine user given to `tailor query` as `<auth>/<name>` belongs to a different Auth service from the one the queried application uses. `error.context` names the `machineUser`, the application's `authNamespace`, and the `app`.",
  },
  QUERY_NAMESPACE_AMBIGUOUS: {
    description:
      "a SQL query given to `tailor query` without `--namespace` references tables of more than one TailorDB namespace. `error.context.namespaces` lists them.",
  },
  QUERY_NAMESPACE_UNRESOLVED: {
    description:
      "`tailor query` could not tell which TailorDB namespace a SQL query runs in: the config has several namespaces, `--namespace` is not given, and the query references no table, or references tables that none of the namespaces has in the workspace. `error.context.namespaces` lists the namespaces, and `error.context.tables` the tables not found, when that is the cause.",
  },
  QUERY_RESULT_TOO_LARGE: {
    description:
      "the query that `tailor query` ran in the workspace finished, but its result is larger than the 4 MiB that one call can return. What the query wrote is stored, except in a transaction that it did not commit.",
  },
  QUERY_SCHEMA_LOAD_FAILED: {
    description:
      "the Platform reports that it could not load the TailorDB schema of the namespace a SQL query of `tailor query` runs in.",
  },
  REBASELINE_CANCELLED: {
    description: "the `tailor tailordb migration rebaseline` confirmation was declined.",
    beta: true,
  },
  REBASELINE_CHECKPOINT_BEHIND: {
    description: "the workspace's checkpoint is not the latest local migration.",
    beta: true,
  },
  REBASELINE_CHECKPOINT_UPDATE_FAILED: {
    description:
      "the local migration history was replaced, but resetting the workspace's checkpoint to `0000` failed.",
    beta: true,
  },
  REBASELINE_REMOTE_HISTORY_INVALID: {
    description: "the workspace's migration history ID cannot be read.",
    beta: true,
  },
  REBASELINE_REMOTE_HISTORY_MISMATCH: {
    description:
      "the workspace records a different migration history ID from the local migration files.",
    beta: true,
  },
  REBASELINE_REMOTE_SCHEMA_MISMATCH: {
    description: "the workspace's tables do not match the latest migration.",
    beta: true,
  },
  REBASELINE_STATE_CHANGED: {
    description:
      "the workspace's migration history ID, the migration files, or the local table or config files changed while `rebaseline` was running, for example while it waited for confirmation.",
    beta: true,
  },
  REMOVE_CANCELLED: {
    description: "the `tailor remove` confirmation was declined; nothing was deleted.",
  },
  RESERVED_VAULT_NAME: {
    description:
      "a vault declared in `defineSecretManager()` has the name `idp-<namespace>-<client>` of the vault that `tailor deploy` creates for one of the config's IdP clients.",
  },
  RESOLVER_NAMESPACE_AMBIGUOUS: {
    description:
      "the resolver file that `tailor function run` runs matches the `files` patterns of more than one resolver namespace in the config, and each namespace applies its own `defaultPermission`. `error.context.namespaces` lists them.",
  },
  RPC_ABORTED: {
    description:
      "a request to the Platform failed with status `aborted`, and no more specific code covers the failure. `error.message` starts with `[aborted]` and carries the Platform's message.",
  },
  RPC_ALREADY_EXISTS: {
    description:
      "a request to the Platform failed with status `already_exists`, and no more specific code covers the failure. `error.message` starts with `[already_exists]` and carries the Platform's message.",
  },
  RPC_CANCELED: {
    description:
      "a request to the Platform failed with status `canceled`, and no more specific code covers the failure. `error.message` starts with `[canceled]` and carries the Platform's message.",
  },
  RPC_DATA_LOSS: {
    description:
      "a request to the Platform failed with status `data_loss`, and no more specific code covers the failure. `error.message` starts with `[data_loss]` and carries the Platform's message.",
  },
  RPC_DEADLINE_EXCEEDED: {
    description:
      "a request to the Platform failed with status `deadline_exceeded`, and no more specific code covers the failure. `error.message` starts with `[deadline_exceeded]` and carries the Platform's message.",
  },
  RPC_FAILED_PRECONDITION: {
    description:
      "a request to the Platform failed with status `failed_precondition`, and no more specific code covers the failure. `error.message` starts with `[failed_precondition]` and carries the Platform's message.",
  },
  RPC_INTERNAL: {
    description:
      "a request to the Platform failed with status `internal`, and no more specific code covers the failure. `error.message` starts with `[internal]` and carries the Platform's message.",
  },
  RPC_INVALID_ARGUMENT: {
    description:
      "a request to the Platform failed with status `invalid_argument`, and no more specific code covers the failure. `error.message` starts with `[invalid_argument]` and carries the Platform's message.",
  },
  RPC_NOT_FOUND: {
    description:
      "a request to the Platform failed with status `not_found`, and no more specific code covers the failure. `error.message` starts with `[not_found]` and carries the Platform's message.",
  },
  RPC_OUT_OF_RANGE: {
    description:
      "a request to the Platform failed with status `out_of_range`, and no more specific code covers the failure. `error.message` starts with `[out_of_range]` and carries the Platform's message.",
  },
  RPC_PERMISSION_DENIED: {
    description:
      "a request to the Platform failed with status `permission_denied`, and no more specific code covers the failure. `error.message` starts with `[permission_denied]` and carries the Platform's message.",
  },
  RPC_RESOURCE_EXHAUSTED: {
    description:
      "a request to the Platform failed with status `resource_exhausted`, and no more specific code covers the failure. `error.message` starts with `[resource_exhausted]` and carries the Platform's message.",
  },
  RPC_UNAUTHENTICATED: {
    description:
      "a request to the Platform failed with status `unauthenticated`, and no more specific code covers the failure. `error.message` starts with `[unauthenticated]` and carries the Platform's message.",
  },
  RPC_UNAVAILABLE: {
    description:
      "a request to the Platform failed with status `unavailable`, or with a connection error such as a refused or reset connection, a host name that does not resolve, or `PING timed out`, and no more specific code covers the failure. `error.message` starts with `[unavailable]` and carries the Platform's message or the connection error. A request whose connection was reset or stopped answering may still have taken effect.",
  },
  RPC_UNIMPLEMENTED: {
    description:
      "a request to the Platform failed with status `unimplemented`, and no more specific code covers the failure. `error.message` starts with `[unimplemented]` and carries the Platform's message.",
  },
  RPC_UNKNOWN: {
    description:
      "a request to the Platform failed with status `unknown`, and no more specific code covers the failure. `error.message` starts with `[unknown]` and carries the Platform's message.",
  },
  SANDBOX_DESTROY_CANCELLED: {
    description: "the `tailor sandbox destroy` confirmation was declined.",
  },
  SANDBOX_EXECUTION_NOT_FOUND: {
    description:
      "the Platform reports no sandbox execution with the given ID (`tailor sandbox executions <execution-id>`).",
  },
  SANDBOX_NOT_FOUND: {
    description:
      "the Platform reports no sandbox with the given ID, or no sandbox that is not destroyed with the given name (`tailor sandbox get`, `tailor sandbox destroy`, `tailor sandbox executions`).",
  },
  SANDBOX_REFERENCE_INVALID: {
    description:
      "a call to `getSandbox()` or `listSandboxExecutions()` gives both or neither of `sandboxId` and `name`; an empty value counts as not given.",
  },
  SANDBOX_STATUS_INVALID: {
    description:
      "the `--status` given to `tailor sandbox list` or `tailor sandbox executions` is not one of their statuses.",
  },
  SCAFFOLD_FILE_EXISTS: {
    description:
      "the file that `tailor workflow scaffold` would create already exists; it was left unchanged.",
  },
  SCAFFOLD_PATH_INVALID: {
    description: "the path given to `tailor workflow scaffold` does not end with `.ts`.",
  },
  SCRIPT_EXISTS: {
    description:
      "the script given to `tailor function scaffold` already exists, the project configures `kyselyTypePlugin`, and no `db.snapshot.json` is next to the script.",
  },
  SCRIPT_NAMESPACE_MISMATCH: {
    description:
      "the `db.snapshot.json` next to the script given to `tailor function scaffold` was generated for a different TailorDB namespace from the one `--namespace` names.",
  },
  SCRIPT_NAMESPACE_REQUIRES_REMOTE: {
    description:
      "without `--remote`, `tailor function scaffold` targets a TailorDB namespace that the config does not own, one it declares `external` or does not declare at all, taken from `--namespace` or from the `db.snapshot.json` next to the script.",
  },
  SCRIPT_OUTCOME_READ_TIMEOUT: {
    description:
      "reading the result of a finished script run did not finish within one minute. `tailor workflow run` and `runWorkflowJobAsTemporaryWorkflow()` report this as `WORKFLOW_RUN_OUTCOME_UNAVAILABLE`.",
  },
  SCRIPT_PATH_INVALID: {
    description:
      "the script path given to `tailor function scaffold` does not end with `.ts`, or is the `db.ts` that the command generates next to scripts.",
  },
  SCRIPT_SCHEMA_DRIFT: {
    description:
      "the tables and fields recorded in the `db.snapshot.json` next to the script that `tailor function run` runs no longer match the deployed schema, or the local table definitions when the config owns the namespace.",
  },
  SCRIPT_SCHEMA_NOT_FOUND: {
    description:
      "the TailorDB namespace that `tailor function scaffold` generates script-scoped types for has no tables: none deployed in the workspace with `--remote`, none defined locally otherwise.",
  },
  SCRIPT_SNAPSHOT_INVALID: {
    description:
      "the `db.snapshot.json` next to the script that `tailor function run` runs is not valid JSON or does not have the expected structure.",
  },
  SCRIPT_WORKFLOW_EXECUTION_ACTIVE: {
    description:
      "a temporary workflow that `tailor seed apply` or `withScriptWorkflow()` runs a script through, or that `assertNoActiveScriptWorkflow()` checks (both from `@tailor-platform/sdk/cli`), still has a running execution from an earlier run, such as one that was interrupted or stopped through `signal`, or whose execution could not be followed to its end. `error.context.workflowName` and `error.context.executionId` name it.",
  },
  SECRET_CREATION_CANCELLED: {
    description:
      "the confirmation that `tailor secret create` asks for before writing to a vault that a config manages was declined.",
  },
  SECRET_DELETION_CANCELLED: {
    description:
      "the name entered at the `tailor secret delete` confirmation did not match the secret's name.",
  },
  SECRET_EXISTS: {
    description:
      "the Platform reports that the vault already has a secret with the name given to `tailor secret create`.",
  },
  SECRET_NOT_FOUND: {
    description:
      "the Platform reports that the secret named in `tailor secret update` or `tailor secret delete` does not exist in the vault.",
  },
  SECRET_UPDATE_CANCELLED: {
    description:
      "the confirmation that `tailor secret update` asks for before writing to a vault that a config manages was declined.",
  },
  SECRET_VALUE_INVALID_UTF8: {
    description:
      "the secret value that `tailor secret create` or `tailor secret update` read from standard input is not valid UTF-8.",
  },
  SECRET_VALUE_REQUIRED: {
    description:
      "`tailor secret create` or `tailor secret update` was given no `--value`, and standard input is a terminal or holds an empty value.",
  },
  SECRET_VALUE_TOO_LARGE: {
    description:
      "the secret value that `tailor secret create` or `tailor secret update` read from standard input is larger than 128 KiB, not counting one trailing newline.",
  },
  SEED_DATA_FILE_SHARED_TABLE_NAME: {
    description:
      "a seed data file named after a table alone, `<Table>.jsonl` in the seed plugin's `data` directory, holds rows, but several TailorDB namespaces of the workspace config define a table of that name, and seed data names each of those tables by its namespace. `error.context.file` names the file, and `error.context.entities` the seed data names of those tables.",
    beta: true,
  },
  SEED_DATA_INVALID: {
    description:
      "`tailor tailordb migration test --data seed` found that the seed plugin's `data` path is not a directory, or that a line of a `data/*.jsonl` file it loads is not valid JSON or not a JSON object. For an invalid line, `error.context.file` and `error.context.line` name it.",
    beta: true,
  },
  SEED_DATA_NOT_FOUND: {
    description:
      "the seed plugin's `data` directory, which `tailor tailordb migration test --data seed` loads, does not exist.",
    beta: true,
  },
  SEED_IDP_USER_AUTH_AMBIGUOUS: {
    description:
      "several Auth services of a workspace config use a built-in IdP with a `userProfile`, but `seedPlugin` seeds the users of only one. The `tailor seed` commands and `tailor tailordb migration test --data seed` report it with `error.context.auths` listing those Auth services; `tailor generate` reports it in the `error.context.failures` of `PLUGIN_GENERATION_FAILED`.",
    beta: true,
  },
  SEED_MESSAGE_SIZE_EXCEEDED: {
    description:
      "the seed data cannot be split into parts that each fit the 3.5 MiB that one seed run takes: a single row is larger than that on its own, and `error.context.type` names its table, or, in `tailor tailordb migration test --data seed`, the bundled seed script leaves no room for data.",
  },
  SEED_PLUGIN_NOT_CONFIGURED: {
    description:
      "the config's plugins do not include `seedPlugin`, which the `tailor seed` commands and `tailor tailordb migration test --data seed` read the seed data location from. `error.context.file` names the config.",
  },
  SEED_SHARED_TABLE_NAMES_UNSUPPORTED: {
    description:
      "several TailorDB namespaces of the workspace config define tables of the same name, and the installed `@tailor-platform/sdk-plugin-seed` is a version whose `tailor seed` commands cannot tell them apart. `error.context.file` names the config.",
    beta: true,
  },
  SERVICE_IN_USE: {
    description:
      "`tailor deploy` or `tailor remove` would delete a resource that something still uses, such as a TailorDB namespace or Auth service that an application references, a machine user that an executor runs as, or a secret that a webhook executor names, so the command stopped before changing anything. `error.context.uses` lists each such resource and what uses it.",
  },
  STATIC_WEBSITE_DEPLOY_TIMEOUT: {
    description:
      "uploading and publishing a static website's files did not finish within 10 minutes, in `tailor staticwebsite deploy` or when a plugin's `onDeployed` hook publishes a site during `tailor deploy`; the deploy reports the hook's failure as `DEPLOYED_HOOK_FAILED`.",
  },
  STATIC_WEBSITE_DOMAIN_NOT_FOUND: {
    description:
      "the Platform reports no custom domain in the workspace with the name given to `tailor staticwebsite domain get`.",
  },
  STATIC_WEBSITE_NOT_FOUND: {
    description:
      "the Platform reports no static website in the workspace with the name given to `tailor staticwebsite get` or `tailor staticwebsite domain list`.",
  },
  STATIC_WEBSITE_TRANSFER_IN_FLIGHT: {
    description:
      "`tailor deploy` or `tailor remove` would delete a static website while one of its custom domains is offered for transfer with `transferTo`. `error.context` names the `staticWebsiteName`, the `domain`, and the `targetWorkspaceId` it is offered to.",
  },
  STATIC_WEBSITE_UPLOAD_TIMEOUT: {
    description:
      "uploading one file of a static website did not finish within 2 minutes. `error.context.file` names the file, relative to the directory being deployed.",
  },
  STATIC_WEBSITE_URL_NOT_ASSIGNED: {
    description:
      "an `env` value that `tailor deploy` resolves refers to the `url` of a static website that exists in the workspace but has no URL assigned yet.",
  },
  STATIC_WEBSITE_URL_NOT_RESOLVED: {
    description:
      "an `env` value set from the `url` of a static website that the `tailor deploy` run defines still has no URL after the deploy created the site and rebuilt to pick up its URL.",
  },
  SYMLINK_LOOP: {
    description:
      "the CLI's config file (`~/.config/tailor-platform/config.yaml`, or `tailor-platform/config.yaml` under `XDG_CONFIG_HOME`) is a symbolic link that does not reach a file within 40 links, for example because the links form a loop, so the command could not save it. `error.context.path` names the file.",
  },
  SYNTAX_INVALID: {
    description:
      "a `.ts` or `.mts` file that the CLI loads cannot be parsed: the config, a TailorDB type, resolver, executor, workflow, or HTTP adapter file, the file passed to `tailor function run`, or a file one of them imports. `error.context.file` names the file, and `error.context.line` the line when known.",
  },
  TAILORDB_ENUM_VALUE_IN_USE: {
    description:
      "the Platform refused a table update that removes enum values from a field because some records still hold them (`tailor deploy`, `tailor tailordb migration sync`, `tailor tailordb migration resolve`, `tailor tailordb migration test`). The error message names each field and the values the update removes. A `tailor deploy` that makes the update while applying a migration can report the failure as `MIGRATION_ROLLED_BACK` or `MIGRATION_PARTIALLY_APPLIED` instead.",
  },
  TAILORDB_HOOK_UNRESOLVED_REFERENCE: {
    description:
      "a hook or validator of a TailorDB table uses a variable that cannot be resolved from the imports and top-level declarations of the file that defines the table, such as a local variable of an enclosing function, also when the file has a top-level variable of the same name. `error.context` names the `tableName`, the `kind` of hook or validator, and the variable `names`.",
  },
  TAILORDB_NAMESPACE_EXTERNAL: {
    description:
      "the namespace that `tailor tailordb truncate --namespace` names is declared `external` in the config, which does not own it.",
  },
  TAILORDB_NAMESPACE_NOT_CONFIGURED: {
    description:
      "the config defines no TailorDB namespace for the command to use: `tailor query` runs SQL without `--namespace` and the config declares no namespace, or `tailor function scaffold` gets no namespace from `--namespace` or a `db.snapshot.json` and the config declares none or, without `--remote`, only external ones.",
  },
  TAILORDB_NAMESPACE_NOT_FOUND: {
    description:
      "a TailorDB namespace that the command targets, such as one given with `--namespace`, is not defined in the config; the `tailor tailordb migration` commands also report it for a namespace that has no `migration` configured.",
  },
  TAILORDB_NAMESPACE_REQUIRED: {
    description:
      "`tailor function scaffold` was given no `--namespace`, no `db.snapshot.json` next to the script names one, and the config defines several TailorDB namespaces it could target.",
  },
  TAILORDB_PERMISSION_INVALID: {
    description:
      "a TailorDB table has no `.permission()`, or has GraphQL operations enabled but no `.gqlPermission()`. `error.context.namespace` names the namespace, and `error.context.errors` describes the problem of each table.",
  },
  TAILORDB_PERMISSION_OPERAND_UNSUPPORTED: {
    description:
      "a condition of a TailorDB table's GraphQL permission compares a field reference other than `{ user: ... }`, such as a record field, which GraphQL permissions do not support.",
  },
  TAILORDB_REPLICATION_DESTINATION_DATASET_IN_USE: {
    description:
      "a replication destination that `tailor deploy` would create writes to a BigQuery dataset that another destination in the workspace still uses; a dataset has at most one destination. `error.context.taken` lists them.",
  },
  TAILORDB_REPLICATION_DESTINATION_IMMUTABLE: {
    description:
      "a replication destination in the config names a different BigQuery project or dataset from the deployed destination of the same name, and a destination's dataset cannot change. `error.context.destinations` lists them.",
  },
  TAILORDB_REPLICATION_IN_USE: {
    description:
      "`tailor deploy` or `tailor remove` would delete a replication destination, or a TailorDB table, that a replication the run does not manage still uses. `error.context.blocked` lists them.",
  },
  TAILORDB_REPLICATION_NOT_FOUND: {
    description:
      "the Platform reports no TailorDB replication in the workspace with the name given to `tailor tailordb replication status` or `tailor tailordb replication repair`.",
  },
  TAILORDB_REPLICATION_REPAIR_CANCELLED: {
    description:
      "the `tailor tailordb replication repair` confirmation to copy the tables of the given `--type`s again in full was declined.",
  },
  TAILORDB_REPLICATION_TABLE_CONFLICT: {
    description:
      "a deploy would make two TailorDB tables write the same BigQuery table: one replication has tables whose `<tablePrefix><TableName>` names differ only in case, or a replication would write a table that another replication of the same destination, which the deploy does not change, still writes. `error.context.collisions` or `error.context.conflicts` lists them.",
  },
  TAILORDB_REQUIRED_FIELD_HAS_NULL_VALUES: {
    description:
      "the Platform refused a table update that makes a field required because some records have no value for it (`tailor deploy`, `tailor tailordb migration sync`, `tailor tailordb migration resolve`, `tailor tailordb migration test`). A `tailor deploy` that makes the update while applying a migration can report the failure as `MIGRATION_ROLLED_BACK` or `MIGRATION_PARTIALLY_APPLIED` instead.",
  },
  TAILORDB_TABLE_NAMESPACE_AMBIGUOUS: {
    description:
      "a table name given without `--namespace` to `tailor tailordb truncate` (including the truncation `tailor seed apply` runs) or in a SQL `tailor query` matches tables deployed in several of the config's TailorDB namespaces. `error.context.tables` lists each such table with its `namespaces`.",
  },
  TAILORDB_TABLE_NOT_FOUND: {
    description:
      "a table name given to `tailor tailordb truncate` matches no table deployed in the config's TailorDB namespaces, or in the namespace that `--namespace` names.",
  },
  TAILORDB_VALIDATOR_ASYNC_UNSUPPORTED: {
    description:
      "a field-level or table-level validator of a TailorDB table is an `async` function. `error.context.tableName` names the table, and `error.context.kind` is `validate` for a field validator or `typeValidate` for a table validator.",
  },
  TRANSPORT_DISCONNECTED: {
    description:
      "the connection to the Platform broke off while a request was in flight, for example with `ECONNRESET` or `ETIMEDOUT`, so the request's result is unknown. `error.context.method` names the request, and `error.context.transportCode` the connection error.",
  },
  TRUNCATE_CANCELLED: { description: "a `tailor tailordb truncate` confirmation was declined." },
  TRUNCATE_OPTIONS_CONFLICT: {
    description:
      "`tailor tailordb truncate` was given `--all` together with `--namespace` or table names.",
  },
  TRUNCATE_TARGET_REQUIRED: {
    description:
      "`tailor tailordb truncate` was given none of `--all`, `--namespace`, and table names.",
  },
  UNEXPECTED_ERROR: {
    description:
      "the command failed in a way that has no dedicated code, including an error inside the SDK itself.",
  },
  UNKNOWN_ERROR: {
    description:
      "the command failed with a thrown value that is not an `Error`; `error.message` holds its text form.",
  },
  UNRESOLVED_IMPORT: {
    description:
      "an import in code that the CLI bundles before running it locally or deploying it, such as a resolver, executor, workflow job, or script, cannot be resolved. The message names each specifier and the file that imports it.",
  },
  UNSCOPED_EXPIRED: {
    description:
      "`tailor workspace prune --expired` was given neither `--organization-root` nor `--folder-id`.",
  },
  UNSCOPED_ZERO_AGE: {
    description:
      "`tailor workspace prune` was given an `--older-than` of zero, which turns the age check off, and neither `--organization-root` nor `--folder-id`.",
  },
  UPGRADE_CODEMOD_FAILED: {
    description:
      "`@tailor-platform/sdk-codemod`, which `tailor upgrade` runs through `npx`, exited with a non-zero code without writing a result.",
  },
  UPGRADE_CODEMOD_OUTPUT_INVALID: {
    description:
      "the output of `@tailor-platform/sdk-codemod`, which `tailor upgrade` runs, is not valid JSON.",
  },
  UPGRADE_CODEMOD_SPAWN_FAILED: {
    description:
      "`tailor upgrade` could not run `@tailor-platform/sdk-codemod` through `npx`: the process could not be started, for example because `npx` is not available, or it did not finish within 5 minutes.",
  },
  UPGRADE_COMPLETED_WITH_ERRORS: {
    description:
      "`tailor upgrade` ran the codemods, but at least one of them failed. The command's output lists each failed codemod with its error.",
  },
  UPGRADE_SDK_VERSION_UNDETECTED: {
    description:
      "`tailor upgrade` found no installed `@tailor-platform/sdk` in the `node_modules` of the `--path` directory or of any directory above it, so it has no version to upgrade to.",
  },
  USER_CONFIG_DIRECTORY_NOT_FOUND: {
    description:
      "the CLI could not locate its config directory: `XDG_CONFIG_HOME` is not set and no home directory could be found.",
  },
  USER_DEFAULT_FOLDER_WITHOUT_ORGANIZATION: {
    description:
      "`tailor user update` was given `--default-folder-id` without `--default-organization-id`, or a non-empty `--default-folder-id` with an empty `--default-organization-id`.",
  },
  USER_NAME_INVALID: {
    description:
      "the user passed to `tailor user switch` contains `|`: it looks like a key that combines a platform URL with a user name, not a user name.",
  },
  USER_NOT_FOUND: {
    description:
      "the CLI config has no login on the selected platform for the user the command acts on: the current user (`tailor user current`, `tailor user update`), the user passed to `tailor user switch`, or the profile user of `tailor workspace create --profile-name`.",
  },
  USER_NOT_SET: {
    description:
      "the command finds no current user, in the selected profile or in the CLI config, for example because no one has logged in. `tailor user current`, `tailor user update`, and `tailor workspace create` with `--profile-name` and no `--profile-user` report it.",
  },
  USER_UPDATE_EMPTY: {
    description:
      "`tailor user update` was given neither `--default-organization-id` nor `--default-folder-id`.",
  },
  VAULT_DELETION_CANCELLED: {
    description:
      "the name entered at the `tailor secret vault delete` confirmation prompt did not match the vault name.",
  },
  VAULT_EXISTS: {
    description:
      "`tailor secret vault create` named a vault that the Platform reports already exists in the workspace.",
  },
  VAULT_NOT_FOUND: {
    description:
      "the Platform reports no Secret Manager vault with the given name in the workspace (`tailor secret create`, `tailor secret list`, `tailor secret vault delete`).",
  },
  WORKFLOW_EXECUTION_CANCELED: {
    description:
      "a workflow execution that the command waited for ended as `CANCELED`. The workflow commands report it when they wait (`tailor workflow wait`, and the `--wait` of `tailor workflow start`, `tailor workflow resume`, and `tailor workflow executions`), and `tailor executor trigger --wait` and `tailor executor jobs --wait` report it for the workflow execution that the executor job started.",
  },
  WORKFLOW_EXECUTION_FAILED: {
    description:
      "a workflow execution that the command waited for ended as `FAILED`. The workflow commands report it when they wait (`tailor workflow wait`, and the `--wait` of `tailor workflow start`, `tailor workflow resume`, and `tailor workflow executions`), and `tailor executor trigger --wait` and `tailor executor jobs --wait` report it for the workflow execution that the executor job started.",
  },
  WORKFLOW_EXECUTION_NOT_FOUND: {
    description:
      "the Platform reports no workflow execution with the ID that the command reads, waits for, or resumes: an execution ID given to a `tailor workflow` command, or the execution that `tailor workflow start --wait` or `tailor seed apply` started and waits for. `tailor executor trigger --wait` and `tailor executor jobs --wait` do not fail when the execution that the executor job started is missing: they report a `downstreamExecutionNotTracked` warning.",
  },
  WORKFLOW_EXECUTION_NOT_RESUMABLE: {
    description:
      "`tailor workflow resume` was given an execution that the Platform reports is not in a state it can resume.",
  },
  WORKFLOW_EXECUTION_NOT_SUSPENDED: {
    description:
      "with `--until suspended`, the workflow execution succeeded without stopping at a wait point.",
  },
  WORKFLOW_EXECUTION_POLICY_DUPLICATE: {
    description:
      "two or more policies in the config's `workflow.executionPolicies` have the same `name`. `tailor deploy` checks this while planning, so `--dry-run` reports it too.",
  },
  WORKFLOW_EXECUTION_POLICY_INVALID: {
    description:
      'a policy in the config\'s `workflow.executionPolicies` is invalid: its `key` ends with `*`, its name, key, or `concurrencyPolicy` breaks the execution policy rules, or a `matchType: "prefix"` policy was not created with `defineWorkflowExecutionPolicy()` or `defineWorkflowExecutionPolicies()`. `tailor deploy` checks this while planning, so `--dry-run` reports it too.',
  },
  WORKFLOW_JOB_AMBIGUOUS: {
    description:
      "the file passed to `tailor workflow run` or `tailor function run` exports several workflow jobs, and nothing selects one: no job name was given, and, for `tailor workflow run`, the file has no default-exported workflow whose main job it could start from.",
  },
  WORKFLOW_JOB_NOT_FOUND: {
    description:
      "the file passed to `tailor workflow run` or `tailor function run` exports no workflow job with the name the command selected: the `--job` of `tailor workflow run`, the deprecated `--name` of `tailor function run`, or the main job of the workflow the file exports as default.",
  },
  WORKFLOW_JOB_UNDETECTABLE: {
    description:
      "while bundling workflow jobs (`tailor deploy`, `tailor workflow run`), the CLI could not read from the source which jobs a job starts: a job's `name` is not a string literal or its `body` is not a function expression, a job's `.start()` call is in a function defined outside any job's body, a workflow file calls `execJobFunction` directly, or a bundled job calls `execJobFunction` for a job that is not in the bundle.",
  },
  WORKFLOW_MAIN_JOB_NOT_FOUND: {
    description:
      "`tailor deploy` found no workflow job for a workflow's `mainJob`, for example because the job is not a named export of its file or the file is not matched by the workflow service's `files`. `tailor deploy` checks this while planning, so `--dry-run` reports it too.",
  },
  WORKFLOW_NOT_FOUND: {
    description:
      "the Platform reports no workflow with the given name in the workspace (`tailor workflow get`, `tailor workflow start`).",
  },
  WORKFLOW_POLL_DEADLINE_EXCEEDED: {
    description:
      "the CLI stopped waiting for a workflow execution it started because the wait's deadline passed before the execution finished.",
  },
  WORKFLOW_RUN_ARG_FILE_UNREADABLE: {
    description:
      "the `--arg-file` of `tailor workflow run` could not be read for a reason other than its absence, such as missing read permission or the path being a directory. A file that does not exist is reported as `FILE_NOT_FOUND`.",
  },
  WORKFLOW_RUN_ARG_INVALID: {
    description:
      "the `--arg` value of `tailor workflow run`, or the content of its `--arg-file`, is not valid JSON.",
  },
  WORKFLOW_RUN_ARG_NOT_OBJECT: {
    description:
      "the argument given to `tailor workflow run` with `--arg` or `--arg-file` is JSON but not an object or `null`, such as a number, string, boolean, or array. `runWorkflowJobAsTemporaryWorkflow()` reports this for such an `arg`, and for one that cannot be serialized.",
  },
  WORKFLOW_RUN_BUNDLED_FILE: {
    description:
      "the file passed to `tailor workflow run` or `runWorkflowJobAsTemporaryWorkflow()` is a pre-bundled `.js` file, which holds no workflow job source to run.",
  },
  WORKFLOW_RUN_INTERVAL_TOO_LONG: {
    description:
      "the `--interval` of `tailor workflow run` or `tailor function run --async`, or the `pollIntervalMs` of `runWorkflowJobAsTemporaryWorkflow()`, is longer than 1 minute.",
  },
  WORKFLOW_RUN_JOB_NAME_COLLISION: {
    description:
      "two jobs of a `tailor workflow run` or `runWorkflowJobAsTemporaryWorkflow()` run would be registered on the Platform under the same name.",
  },
  WORKFLOW_RUN_MAIN_JOB_IMPORTED: {
    description:
      "`tailor workflow run` was given no `--job`, or `runWorkflowJobAsTemporaryWorkflow()` no `job`, and the file does not export the main job of the workflow it exports as default: the job is defined in another file.",
  },
  WORKFLOW_RUN_OPTIONS_CONFLICT: {
    description: "`tailor workflow run` was given both `--arg` and `--arg-file`.",
  },
  WORKFLOW_RUN_OUTCOME_UNAVAILABLE: {
    description:
      "`tailor workflow run` or `runWorkflowJobAsTemporaryWorkflow()` could not read the result of its run: the run finished but its result was unreadable, or the run's temporary workflow was removed while it was waited for, before the result was read. `error.context.runId` and `error.context.executionId` identify the run.",
  },
  WORKFLOW_RUN_TIMEOUT_TOO_LONG: {
    description:
      "the `--timeout` of `tailor workflow run` or `tailor function run --async`, or the `timeoutMs` of `runWorkflowJobAsTemporaryWorkflow()`, is longer than 2147483647 ms (about 24 days).",
  },
  WORKFLOW_RUN_WAIT_TIMEOUT: {
    description:
      "`--timeout` elapsed before the run of `tailor workflow run` ended, or `timeoutMs` before that of `runWorkflowJobAsTemporaryWorkflow()`. The run keeps going and its temporary resources stay in place; `error.context.runId` and `error.context.executionId` identify it.",
  },
  WORKFLOW_RUN_WORKFLOW_REQUIRED: {
    description:
      "the file passed to `tailor workflow run` or `runWorkflowJobAsTemporaryWorkflow()` defines no workflow job to run: it exports no job created with `createWorkflowJob`, or the CLI detects it as a resolver or an executor instead.",
  },
  WORKFLOW_SOURCE_PARSE_FAILED: {
    description:
      "a file that the CLI reads while bundling workflow jobs (`tailor deploy`, `tailor workflow run`) has a syntax error: a file that defines workflow jobs, or one it scans for `.start()` calls. `error.context.file` names the file.",
  },
  WORKFLOW_START_INVOKER_AMBIGUOUS: {
    description:
      "a workflow's `.start()` call passes a string literal `invoker`, and several Auth services of the workspace config define that machine user. `tailor deploy` and `tailor workflow run` check this while bundling; `error.context.file` names the calling file and `error.context.workflow` the workflow.",
    beta: true,
  },
  WORKFLOW_START_INVOKER_AUTH_REQUIRED: {
    description:
      "a workflow's `.start()` call passes a string literal `invoker`, but the config has no Auth service to define that machine user. `tailor deploy` and `tailor workflow run` check this while bundling; `error.context.file` names the calling file and `error.context.workflow` the workflow.",
  },
  WORKFLOW_START_INVOKER_NOT_FOUND: {
    description:
      "a workflow's `.start()` call passes a string literal `invoker` that no Auth service of the workspace config defines as a machine user. `tailor deploy` and `tailor workflow run` check this while bundling; `error.context.file` names the calling file and `error.context.workflow` the workflow.",
    beta: true,
  },
  WORKFLOW_START_INVOKER_UNRESOLVED: {
    description:
      "in a workspace config with several Auth services, a workflow's `.start()` call passes options or an `invoker` that the build cannot read, such as a variable, a spread, or a conditional, so the build cannot tell which Auth service the invoker belongs to. `tailor deploy` and `tailor workflow run` check this while bundling; `error.context.file` names the calling file and `error.context.workflow` the workflow.",
    beta: true,
  },
  WORKFLOW_START_TARGET_OUTSIDE_FILES: {
    description:
      "a `.start()` call targets a workflow or job defined in a file that the config's workflow `files` do not include, including one defined in the calling file itself when that file is not included. `tailor deploy` and `tailor workflow run` check this while bundling; `error.context.file` names the calling file and `error.context.targetFile` the file that defines the target.",
  },
  WORKFLOW_START_TARGET_UNDETECTABLE: {
    description:
      "a `.start()` call is made on an export of a workflow file that the build does not detect as a workflow or job, so the call cannot be rewritten. The build detects the file's default-exported workflow and the workflows and jobs created in the file with a literal `name`; `error.context.file` names the calling file.",
  },
  WORKFLOW_STATUS_INVALID: {
    description:
      "the `--status` filter of `tailor workflow executions` is not a workflow execution status; the message lists the valid ones.",
  },
  WORKFLOW_WAIT_POINT_KEY_INVALID: {
    description:
      "a wait point key declared with `createWaitPoint` or `createWaitPoints` breaks the key rules, for example it falls outside the key grammar, has `$params` declared through `createWaitPoint` or a property name, or has `$params` and no literal segment. `tailor deploy` checks the keys after loading the application; `error.context.failures` lists one message per key.",
  },
  WORKFLOW_WAIT_TIMEOUT: {
    description:
      "the workflow execution did not reach the `--until` target before `--timeout` elapsed (`tailor workflow wait`, and the `--wait` of `tailor workflow start`, `tailor workflow resume`, and `tailor workflow executions`). `error.context.status` holds the last status seen.",
  },
  WORKSPACE_CONTEXT_CONFLICT: {
    description:
      "the config files that `tailor deploy` deploys together have saved workspace selections that name different workspaces, no workspace was given explicitly, and the run cannot prompt (`deploy()` never does). `error.context.savedWorkspaceIds` lists the saved workspaces.",
  },
  WORKSPACE_CONTEXT_SAVE_FAILED: {
    description:
      "`tailor deploy` deploys several config files and could not save the workspace it selected or created as the saved selection of every one of them. `error.context.workspaceId` names the workspace and `error.context.configPaths` the config files.",
  },
  WORKSPACE_CONTEXT_STALE: {
    description:
      "`tailor deploy` found a saved workspace selection for the config, but that workspace is not among the workspaces the account can access, for example because it was deleted, and the run cannot prompt for another (`deploy()` never does). `error.context.savedWorkspaceIds` lists the saved selection and `error.context.workspaces` the accessible workspaces.",
  },
  WORKSPACE_CREATE_CONFLICT: {
    description:
      "`tailor deploy --create-workspace` found that the account's only workspace does not match the requested name, region, organization, and folder. `error.context.existingWorkspace` describes that workspace.",
  },
  WORKSPACE_CREATE_FLAG_REQUIRED: {
    description:
      "`tailor deploy` was given `--workspace-name` or `--workspace-region` without `--create-workspace`. `error.context.options` lists the options given, such as `workspaceName`.",
  },
  WORKSPACE_CREATE_OPTIONS_INVALID: {
    description:
      "the workspace that `tailor deploy` would create has invalid options: the name is not a valid workspace name, the region is empty or not one the Platform offers, an organization or folder ID is invalid, a folder is given without an organization, or no organization is given or selected.",
  },
  WORKSPACE_CREATE_OPTIONS_REQUIRED: {
    description:
      "`tailor deploy --create-workspace` has to create a workspace in a run that cannot prompt (`deploy()` never does), but `--workspace-name` or `--workspace-region` is missing. `error.context.missingOptions` lists the missing options, such as `workspaceRegion`.",
  },
  WORKSPACE_CREATION_CANCELLED: {
    description:
      "the confirmation to create a workspace in an interactive `tailor deploy` was declined.",
  },
  WORKSPACE_CREATION_DISABLED_IN_DRY_RUN: {
    description:
      "`tailor deploy --dry-run` would have to create a workspace to build its plan, for example because the account has none, and a dry run creates no workspace. `error.context.availableRegions` lists the regions a workspace can be created in.",
  },
  WORKSPACE_CREATION_FAILED: {
    description:
      "creating a workspace during `tailor deploy` failed without a definite answer from the Platform, such as a timeout, a lost connection, or an internal error, so the workspace may have been created.",
  },
  WORKSPACE_DELETION_CANCELLED: {
    description:
      "the name entered at the `tailor workspace delete` confirmation prompt did not match the workspace name.",
  },
  WORKSPACE_FOLDER_WITHOUT_ORGANIZATION: {
    description:
      "`tailor workspace create` was given a folder (`--folder-id` or `TAILOR_PLATFORM_FOLDER_ID`) without an organization (`--organization-id` or `TAILOR_PLATFORM_ORGANIZATION_ID`).",
  },
  WORKSPACE_ID_INVALID: {
    description:
      "the workspace ID from `--workspace-id`, `TAILOR_PLATFORM_WORKSPACE_ID`, or the selected profile is not a valid UUID.",
  },
  WORKSPACE_ID_REQUIRED: {
    description:
      "the command needs a workspace, but no `--workspace-id`, `TAILOR_PLATFORM_WORKSPACE_ID`, or selected profile names one.",
  },
  WORKSPACE_NOT_FOUND: {
    description:
      "the workspace with the given ID was not found: the Platform reports no such workspace (`tailor workspace get`, `tailor workspace delete`, `tailor deploy`), or it is not among the workspaces the user can access (`tailor profile create`, `tailor profile update`). `tailor deploy` also reports it when it is given no workspace, the project has no saved selection, the account has no workspace, and a run that cannot prompt (`deploy()` never does) has neither `--create-workspace` nor `--dry-run`.",
  },
  WORKSPACE_ORGANIZATION_MISSING: {
    description:
      "a workspace that the Platform returned has no organization. Commands that read workspace details report it, such as `tailor workspace list`, `tailor workspace get`, and `tailor deploy`.",
  },
  WORKSPACE_ORGANIZATION_REQUIRED: {
    description:
      "a new workspace has no organization to belong to: `tailor workspace create` got none from `--organization-id`, `TAILOR_PLATFORM_ORGANIZATION_ID`, or the user's default organization, or the user belongs to no organization when an interactive `tailor deploy` creates a workspace without one.",
  },
  WORKSPACE_REGION_INVALID: {
    description:
      "the `--region` of `tailor workspace create` is not one of the regions the Platform offers; the message lists them.",
  },
  WORKSPACE_RESTORATION_CANCELLED: {
    description:
      "the `tailor workspace restore` confirmation was answered with something other than `yes`.",
  },
  WORKSPACE_SELECTION_REQUIRED: {
    description:
      "`tailor deploy` or `deploy()` was given no workspace and found no saved selection it could use, and the account has workspaces to choose from, but the run cannot prompt (`deploy()` never does). `error.context.workspaces` lists the accessible workspaces.",
  },
  WORKSPACE_TTL_WRITE_FAILED: {
    description:
      "`tailor workspace create --ttl` created the workspace but could not confirm that the expiry was recorded on it; the write may still have landed. `error.context.workspaceId` names the workspace and `error.context.requestedExpiresAt` the requested expiry.",
  },
  WORKSPACE_USER_REMOVAL_CANCELLED: {
    description:
      "the `tailor workspace user remove` confirmation was answered with something other than `yes`.",
  },
} as const satisfies Record<string, CLIErrorCodeEntry>;

/**
 * Codes a released version reported and this one no longer does. `check:error-codes` fails when a
 * released code is in neither this map nor `cliErrorCodes`.
 */
export const removedCliErrorCodes = {
  DEPLOY_LOCK_TIMEOUT: {
    description:
      "`tailor deploy` or `tailor remove` waited 5 minutes for another run for the same application and workspace, from the same project directory, to release the lock it held while it changed secrets and auth connections.",
    replacedBy: "DEPLOY_LOCK_HELD",
  },
} as const satisfies Record<string, RemovedCLIErrorCodeEntry>;

export type CLIErrorCode = keyof typeof cliErrorCodes;
