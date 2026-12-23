import { configIssuesError } from "#/cli/errors/validation-errors";
import { type FlatIssue } from "#/cli/errors/zod-issues";
import { type TailorDBService, tailorDBNamespacesDefining } from "#/cli/services/tailordb/service";
import { type AuthConfigSchema } from "#/parser/service/auth/index";
import { processRelationMetadata } from "#/parser/service/tailordb/relation";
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

type TenantIdFieldIssue = FlatIssue & { suggestion: string };

function collectTenantIdFieldIssues(input: TenantIdFieldCheckInput): TenantIdFieldIssue[] {
  const { config, configKeyPath } = input;
  const { tenantProvider, userProfile } = config;
  const issues: TenantIdFieldIssue[] = [];
  const reportAt = (path: string[], message: string, suggestion: string) => {
    issues.push({ path: [...configKeyPath, ...path], message, suggestion });
  };

  if (tenantProvider && !userProfile) {
    reportAt(
      ["userProfile"],
      "tenantProvider is set, but userProfile is missing",
      "Set `userProfile` with `tenantIdField`, or remove `tenantProvider`.",
    );
  }
  if (!userProfile) {
    return issues;
  }

  const { tenantIdField, type } = userProfile;
  const fieldPath = ["userProfile", "tenantIdField"];
  if (tenantProvider && !tenantIdField) {
    reportAt(
      fieldPath,
      "tenantProvider is set, but userProfile.tenantIdField is missing",
      "Set `userProfile.tenantIdField` to the user table field that holds the tenant ID.",
    );
  }
  if (tenantIdField && !tenantProvider) {
    reportAt(
      fieldPath,
      "userProfile.tenantIdField is set, but tenantProvider is missing",
      "Set `tenantProvider`, or remove `userProfile.tenantIdField`.",
    );
  }
  if (tenantProvider && tenantIdField) {
    const field = type.fields[tenantIdField];
    if (field?.type !== "uuid" || field.metadata.required === false || field.metadata.array) {
      reportAt(
        fieldPath,
        `userProfile.tenantIdField "${tenantIdField}" must be a required, non-array uuid field`,
        "Declare the field as a required, non-array uuid, such as `db.uuid()`.",
      );
    }
    const relation =
      field?.rawRelation &&
      processRelationMetadata(
        field.rawRelation,
        { tableName: type.name, fieldName: tenantIdField, rawTypes: {} },
        field.metadata,
      );
    if (relation?.unique) {
      reportAt(
        fieldPath,
        `userProfile.tenantIdField "${tenantIdField}" must not be unique or a one-to-one relation, since many users belong to one tenant`,
        'Declare the relation as `{ type: "n-1" }` and remove `unique` from the field.',
      );
    }
    if (relation?.foreignKeyType !== tenantProvider.type || relation.foreignKeyField !== "id") {
      reportAt(
        fieldPath,
        `userProfile.tenantIdField "${tenantIdField}" must be a relation to the id of "${tenantProvider.type}", the table of tenantProvider`,
        `Declare the field as a relation to "${tenantProvider.type}", such as \`db.uuid().relation({ type: "n-1", toward: { table: tenant } })\`.`,
      );
    }
  }
  if (tenantIdField && userProfile.attributes?.tenantId) {
    reportAt(
      ["userProfile", "attributes", "tenantId"],
      "attributes.tenantId is reserved for userProfile.tenantIdField",
      "Remove `tenantId` from `userProfile.attributes`.",
    );
  }
  return issues;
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
          tenantIdFieldIssues.map(({ path, message }) => ({ path, message })),
          [...new Set(tenantIdFieldIssues.map(({ suggestion }) => suggestion))].join("\n"),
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
