import { configIssuesError } from "#/cli/errors/validation-errors";
import { type FlatIssue } from "#/cli/errors/zod-issues";
import { type TailorDBService, tailorDBNamespacesDefining } from "#/cli/services/tailordb/service";
import { type AuthConfigSchema } from "#/parser/service/auth/index";
import { assertDefined } from "#/utils/assert";
import type { AuthConnectionConfig } from "#/types/auth-connection.generated";
import type { z } from "zod";

/**
 * Auth config after `AuthConfigSchema.parse` (e.g. token lifetimes as Duration).
 */
type ParsedAuthConfig = z.output<typeof AuthConfigSchema>;

type UserProfile = NonNullable<ParsedAuthConfig["userProfile"]> & {
  namespace: string;
};

export type AuthService = {
  readonly config: ParsedAuthConfig;
  readonly tailorDBServices: ReadonlyArray<TailorDBService>;
  readonly externalTailorDBNamespaces: ReadonlyArray<string>;
  readonly connections: Readonly<Record<string, AuthConnectionConfig>>;
  readonly userProfile: UserProfile | undefined;
  resolveNamespaces: () => Promise<void>;
};

type TenantIdFieldCheckInput = {
  config: ParsedAuthConfig;
  configKeyPath: readonly (string | number)[];
};

function collectTenantIdFieldIssues(input: TenantIdFieldCheckInput): FlatIssue[] {
  const { config, configKeyPath } = input;
  const tenantIdFieldIssues: FlatIssue[] = [];
  if (config.tenantProvider && !config.userProfile) {
    tenantIdFieldIssues.push({
      path: [...configKeyPath, "userProfile"],
      message: "tenantProvider is set, but userProfile is missing",
    });
  }
  if (config.userProfile) {
    if (config.tenantProvider && !config.userProfile.tenantIdField) {
      tenantIdFieldIssues.push({
        path: [...configKeyPath, "userProfile", "tenantIdField"],
        message: "tenantProvider is set, but userProfile.tenantIdField is missing",
      });
    }
    if (config.userProfile.tenantIdField && !config.tenantProvider) {
      tenantIdFieldIssues.push({
        path: [...configKeyPath, "userProfile", "tenantIdField"],
        message: "userProfile.tenantIdField is set, but tenantProvider is missing",
      });
    }
    if (config.tenantProvider && config.userProfile.tenantIdField) {
      const { tenantIdField, type } = config.userProfile;
      const field = type.fields[tenantIdField];
      if (field?.type !== "uuid" || field.metadata.required === false || field.metadata.array) {
        tenantIdFieldIssues.push({
          path: [...configKeyPath, "userProfile", "tenantIdField"],
          message: `userProfile.tenantIdField "${tenantIdField}" must be a required, non-array uuid field`,
        });
      }
      const relationType = field?.rawRelation?.type;
      if (field?.metadata.unique || relationType === "1-1" || relationType === "oneToOne") {
        tenantIdFieldIssues.push({
          path: [...configKeyPath, "userProfile", "tenantIdField"],
          message: `userProfile.tenantIdField "${tenantIdField}" must not be unique or a one-to-one relation, since many users belong to one tenant`,
        });
      }
      const toward = field?.rawRelation?.toward;
      const targetTable = toward?.table === "self" ? type.name : toward?.table;
      if (targetTable !== config.tenantProvider.type || (toward?.key ?? "id") !== "id") {
        tenantIdFieldIssues.push({
          path: [...configKeyPath, "userProfile", "tenantIdField"],
          message: `userProfile.tenantIdField "${tenantIdField}" must be a relation to the id of "${config.tenantProvider.type}", the table of tenantProvider`,
        });
      }
    }
    if (config.userProfile.tenantIdField && config.userProfile.attributes?.tenantId) {
      tenantIdFieldIssues.push({
        path: [...configKeyPath, "userProfile", "attributes", "tenantId"],
        message:
          "attributes.tenantId is reserved for userProfile.tenantIdField; remove it from attributes",
      });
    }
  }
  return tenantIdFieldIssues;
}

/**
 * Creates a new AuthService instance.
 * @param config - The auth configuration
 * @param tailorDBServices - The TailorDB services
 * @param externalTailorDBNamespaces - External TailorDB namespaces
 * @param configPath - Path of the config file that declares the auth service
 * @param configKeyPath - Path of the auth service in the config file
 * @returns A new AuthService instance
 */
export function createAuthService(
  config: ParsedAuthConfig,
  tailorDBServices: ReadonlyArray<TailorDBService>,
  externalTailorDBNamespaces: ReadonlyArray<string>,
  configPath: string,
  configKeyPath: readonly (string | number)[] = ["auth"],
): AuthService {
  const connections: Record<string, AuthConnectionConfig> = config.connections
    ? { ...config.connections }
    : {};

  let userProfile: UserProfile | undefined;

  return {
    config,
    tailorDBServices,
    externalTailorDBNamespaces,
    connections,
    get userProfile() {
      return userProfile;
    },
    resolveNamespaces: async () => {
      const invalidConfig = (issues: FlatIssue[], suggestion: string) =>
        configIssuesError({
          file: configPath,
          exportName: "default",
          subject: "Tailor config",
          service: { configKey: "auth", name: config.name },
          issues,
          suggestion,
        });

      await Promise.all(tailorDBServices.map((tailordb) => tailordb.loadTypes()));

      const tableIssues: FlatIssue[] = [];
      const checkLocalTable = (namespace: string, typeName: string, path: FlatIssue["path"]) => {
        if (!tailorDBServices.some((service) => service.namespace === namespace)) {
          return;
        }
        const definingNamespaces = tailorDBNamespacesDefining(tailorDBServices, typeName);
        if (!definingNamespaces.includes(namespace)) {
          const elsewhere =
            definingNamespaces.length > 0 ? `, only in ${definingNamespaces.join(", ")}` : "";
          tableIssues.push({
            path: [...configKeyPath, ...path],
            message: `Type "${typeName}" is not defined in TailorDB namespace "${namespace}"${elsewhere}`,
          });
        }
      };

      const resolveUserProfileNamespace = (
        profile: NonNullable<ParsedAuthConfig["userProfile"]>,
      ): string => {
        const typeName = profile.type.name;
        if (profile.namespace) {
          checkLocalTable(profile.namespace, typeName, ["userProfile", "namespace"]);
          return profile.namespace;
        }
        if (tailorDBServices.length === 0 && externalTailorDBNamespaces.length === 1) {
          return assertDefined(
            externalTailorDBNamespaces[0],
            "external TailorDB namespace missing",
          );
        }

        const definingNamespaces = tailorDBNamespacesDefining(tailorDBServices, typeName);
        if (definingNamespaces.length > 1) {
          throw invalidConfig(
            [
              {
                path: [...configKeyPath, "userProfile", "namespace"],
                message: `Type "${typeName}" is defined in several TailorDB namespaces: ${definingNamespaces.join(", ")}`,
              },
            ],
            "Set `userProfile.namespace` to the namespace that owns the user profile table.",
          );
        }
        const [definingNamespace] = definingNamespaces;
        if (!definingNamespace) {
          throw invalidConfig(
            [
              {
                path: [...configKeyPath, "userProfile", "type"],
                message: `Type "${typeName}" not found in any TailorDB namespace`,
              },
            ],
            "Define the type in a TailorDB namespace of this config, or set `userProfile.namespace` to the namespace that owns it.",
          );
        }
        return definingNamespace;
      };

      const tenantIdFieldIssues = collectTenantIdFieldIssues({ config, configKeyPath });
      if (tenantIdFieldIssues.length > 0) {
        throw invalidConfig(
          tenantIdFieldIssues,
          "Set `userProfile.tenantIdField` to the user table field that holds the tenant ID, and leave `tenantId` out of `userProfile.attributes`.",
        );
      }

      const resolvedUserProfile = config.userProfile && {
        ...config.userProfile,
        namespace: resolveUserProfileNamespace(config.userProfile),
      };
      if (config.tenantProvider) {
        checkLocalTable(config.tenantProvider.namespace, config.tenantProvider.type, [
          "tenantProvider",
          "type",
        ]);
      }
      config.scim?.resources.forEach((resource, index) => {
        checkLocalTable(resource.tailorDBNamespace, resource.tailorDBType, [
          "scim",
          "resources",
          index,
          "tailorDBType",
        ]);
      });
      if (tableIssues.length > 0) {
        throw invalidConfig(
          tableIssues,
          "Set each namespace to the TailorDB namespace that defines the table, or define the table in that namespace.",
        );
      }

      if (
        config.tenantProvider &&
        resolvedUserProfile?.tenantIdField &&
        resolvedUserProfile.namespace !== config.tenantProvider.namespace
      ) {
        throw invalidConfig(
          [
            {
              path: [...configKeyPath, "userProfile", "tenantIdField"],
              message: `userProfile.tenantIdField "${resolvedUserProfile.tenantIdField}" relates to "${config.tenantProvider.type}" in TailorDB namespace "${resolvedUserProfile.namespace}", but tenantProvider uses "${config.tenantProvider.type}" in "${config.tenantProvider.namespace}"`,
            },
          ],
          "Set `tenantProvider.namespace` to the namespace of the user table, since a relation reaches only tables of its own namespace.",
        );
      }

      userProfile = resolvedUserProfile;
    },
  };
}
