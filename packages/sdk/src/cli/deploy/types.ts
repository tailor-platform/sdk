import type { OperatorClient } from "#/cli/platform/client";
import type { ConfigServices, EnvOverrides, ServiceSettings } from "#/cli/services/application";
import type { NormalizedSchemaSnapshot } from "#/cli/tailordb/migrate/snapshot";
import type { NamespacedNames } from "#/cli/tailordb/publish-events";
import type { DeployApplication } from "./deploy-application";
import type { DeployOwner, DependentAppsByResource } from "./label";
import type { ApplyPhase } from "./phase";

export type { ApplyPhase };

/** Every namespace a config sees that defines a resource, keyed by the resource's name. */
export type NamespacesByName = ReadonlyMap<string, ReadonlySet<string>>;

export interface TailorDBMigrationTestBaseline {
  migrationNumber: number;
  snapshot: NormalizedSchemaSnapshot;
  historyId: string | null;
}

export type TailorDBMigrationTestSnapshots = ReadonlyMap<string, NormalizedSchemaSnapshot>;

/** What only `tailordb migration test` gives a deploy. */
export interface MigrationTestPlanInputs {
  /** Migration each namespace's data is loaded at. Only the baseline deploy has it, and that deploy runs no migration. */
  migrationTestBaselines?: ReadonlyMap<string, TailorDBMigrationTestBaseline> | undefined;
  /** Schema snapshots to deploy in place of the local tables. */
  migrationTestSnapshots?: TailorDBMigrationTestSnapshots | undefined;
  /** Machine user that runs migration scripts in place of the configured one. */
  migrationMachineUserOverride?: string | undefined;
  /** What to do after a failure, in place of deploying again. */
  testAgain?: string | undefined;
}

/** Deploy inputs that `planTailorDB` reads and no other planner does. */
export interface TailorDBPlanInputs extends MigrationTestPlanInputs {
  noSchemaCheck?: boolean | undefined;
  /** Steps of an in-progress multi-step migration to skip, keyed by namespace. */
  migrationSkipSteps?: ReadonlyMap<string, readonly string[]> | undefined;
  /** Executions of in-progress multi-step migrations that this deploy waited for. */
  awaitedMigrationRuns?: ReadonlySet<string> | undefined;
  /** Profile of this deploy, kept in the migration commands it suggests. */
  migrationRecoveryProfile?: string | undefined;
}

export interface PlanContext extends TailorDBPlanInputs {
  client: OperatorClient;
  workspaceId: string;
  /** Services the config defines. */
  application: Readonly<ConfigServices>;
  /** Applications the config deploys, each exposing some of the services. */
  applications: ReadonlyArray<DeployApplication>;
  /** Owner of the resources the deploy manages, which decides their labels and ownership. */
  owner: DeployOwner;
  forRemoval: boolean;
  config: Readonly<ServiceSettings>;
  /** `env` values each service uses in place of the root values; absent when the plan has none, as in `remove`. */
  envOverrides?: EnvOverrides | undefined;
  forceApplyAll?: boolean | undefined;
  /**
   * Set of IdP names that have at least one executor with an idpUser trigger.
   * Controls how `publishEvents` defaults on each IdP service. Empty when
   * no idpUser triggers are defined.
   */
  idpUserTriggerTargets?: ReadonlySet<string> | undefined;
  /**
   * Auth service names that have at least one executor with an authAccessToken
   * trigger. Controls how `publishSessionEvents` defaults on the Auth service.
   */
  authAccessTokenTriggerTargets?: ReadonlySet<string> | undefined;
  /** Tables that have at least one executor with a TailorDB record trigger. */
  executorUsedTailorDBTables?: NamespacedNames | undefined;
  /** Resolvers that have at least one executor with a resolverExecuted trigger. */
  executorUsedResolvers?: NamespacedNames | undefined;
  /** Static website names planned by any config in the same deploy run. */
  expectedLocalStaticWebsiteNames?: ReadonlySet<string> | undefined;
  /** Planned external Auth IDP config names keyed by Auth namespace. */
  externalAuthIdpConfigNames?: ReadonlyMap<string, string | undefined> | undefined;
  /** Machine user names that every config in the same deploy run defines, keyed by Auth namespace. */
  plannedMachineUsers?: ReadonlyMap<string, ReadonlySet<string>> | undefined;
  /** TailorDB namespaces in the deploy run keyed by the table names they define, for trigger resolution. */
  tailorDBTypeNamespaces?: NamespacesByName | undefined;
  /** Pipeline namespaces in the deploy run keyed by the resolver names they define, for trigger resolution. */
  resolverNamespaces?: NamespacesByName | undefined;
  /** IdP names known to the current deploy run. */
  idpNames?: ReadonlySet<string> | undefined;
  /** Stable ids of every application taking part in the current deploy run. */
  runAppIds?: ReadonlySet<string> | undefined;
  /**
   * Applications that have to take part in the same deploy for this config's
   * resources to be applied the same way, keyed by resource.
   *
   * A planner looks up the resource it is applying and folds the result into that
   * resource's own labels, so a record lives on the thing whose publishing option
   * is at stake rather than on the application.
   */
  dependentApps?: DependentAppsByResource | undefined;
}
