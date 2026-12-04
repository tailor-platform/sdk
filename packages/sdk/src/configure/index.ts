import { t as _t } from "#/configure/types/index";
import type * as helperTypes from "#/types/helpers";

type TailorOutput<T> = helperTypes.output<T>;

export type infer<T> = TailorOutput<T>;
export type output<T> = TailorOutput<T>;

/** TailorDB field type builders. */
// Without the annotation, declaration emit inlines the builders' signatures with their `as` check resolved without the user's tailor.d.ts.
// eslint-disable-next-line import-x/export
export const t: typeof _t = _t;
// eslint-disable-next-line @typescript-eslint/no-namespace, import-x/export
export namespace t {
  export type output<T> = TailorOutput<T>;
  export type infer<T> = TailorOutput<T>;
}

export { type TailorAnyField, type TailorField } from "#/configure/types/type";
export {
  type DateRepresentationRegistry,
  type DecimalRepresentationRegistry,
} from "#/configure/types/field.types";
export {
  type TailorPrincipal,
  type Attributes,
  // oxlint-disable-next-line typescript/no-deprecated -- Stays exported until its removal in v3.
  type AttributeList,
  type Env,
} from "#/runtime/types";
export {
  type AuthMachineUser,
  type MachineUserInvoker,
  type MachineUserNameRegistry,
  type MachineUserName,
} from "#/configure/types/machine-user";
export { type IdpNameRegistry, type IdpName } from "#/configure/types/idp-name";
export {
  type ConnectionNameRegistry,
  type ConnectionName,
} from "#/configure/types/connection-name";
export { type AIGatewayNameRegistry, type AIGatewayName } from "#/configure/types/aigateway-name";
export {
  type AuthNamespaceNameRegistry,
  type AuthNamespaceName,
} from "#/configure/types/auth-namespace-name";
export {
  type SecretVaultNameRegistry,
  type SecretVaultName,
  type SecretNameFor,
} from "#/configure/types/secret-vault-name";

export * from "#/configure/services/index";

// oxlint-disable-next-line typescript/no-deprecated -- Only the array overload of defineConfig is deprecated, until its removal in v3.
export { defineConfig, definePlugins } from "#/configure/config/index";
export { defineApp, defineWorkspace } from "#/configure/config/workspace";
export type { AppDefinition, WorkspaceConfig } from "#/configure/config/types";
export { PluginValidationError } from "#/utils/plugin-validation-error";

// Plugin types for custom plugin development
export type {
  DeployedStaticWebsite,
  PublishableStaticWebsite,
  DeployedOAuth2Client,
  DeployedApplication,
  PluginLogger,
  PublishStaticWebsiteResult,
  DeployedContext,
  DeployedHookResult,
  PluginOutputValue,
  PluginExecOptions,
  PluginExecResult,
  Plugin,
  PluginConfigs,
  PluginFieldExtensions,
  PluginOutput,
  TablePluginOutput,
  TailorDBNamespacePluginOutput,
  // oxlint-disable-next-line typescript/no-deprecated -- Stays exported until its removal in v3.
  NamespacePluginOutput,
  PluginTableProcessContext,
  TailorDBNamespaceLoadedContext,
  // oxlint-disable-next-line typescript/no-deprecated -- Stays exported until its removal in v3.
  PluginNamespaceProcessContext,
  PluginAttachment,
  PluginGeneratedTable,
  PluginGeneratedResolver,
  PluginGeneratedExecutor,
  PluginGeneratedExecutorWithFile,
  PluginExecutorContext,
  PluginExecutorContextBase,
  TailorDBTableForPlugin,
} from "#/plugin/types";

// Generation-time hook context types for plugin development
export type {
  TailorDBReadyContext,
  ResolverReadyContext,
  ExecutorReadyContext,
  TailorDBNamespaceData,
  ResolverNamespaceData,
  GeneratorResult,
} from "#/plugin/types";
