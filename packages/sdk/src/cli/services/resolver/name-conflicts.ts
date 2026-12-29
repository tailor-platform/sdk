import * as inflection from "inflection";
import * as path from "pathe";
import { CLIError } from "#/cli/errors/errors";
import { compareCodePoints } from "#/cli/errors/validation-errors";
import {
  tailorDBTypeDefinitionSource,
  type TailorDBTypeDefinitionSource,
} from "#/cli/services/tailordb/type-name-validation";
import type { LoadedConfig, LoadedWorkspaceConfig } from "#/cli/config/config-loader";
import type { AuthService } from "#/cli/services/auth/service";
import type { ResolverService } from "#/cli/services/resolver/service";
import type { TailorDBService } from "#/cli/services/tailordb/service";
import type { TailorDBType } from "#/parser/service/tailordb/types";
import type { GqlOperations } from "#/types/tailordb.generated";

export interface AssertNoResolverNameConflictsParams {
  /** Config the services come from. */
  config: Pick<LoadedConfig, "name"> | Pick<LoadedWorkspaceConfig, "apps">;
  /** TailorDB services with their tables loaded. */
  tailorDBServices: ReadonlyArray<
    Pick<TailorDBService, "namespace" | "config" | "types" | "typeSourceInfo">
  >;
  /** Resolver services with their resolvers loaded. */
  resolverServices: ReadonlyArray<
    Pick<ResolverService, "namespace" | "resolvers" | "pluginIdByFile">
  >;
  /** Auth services the config defines. */
  authServices: ReadonlyArray<{
    readonly config: Pick<AuthService["config"], "name" | "userProfile">;
  }>;
}

type GeneratedFor =
  | ({ kind: "tailordb-type"; name: string; namespace: string } & TailorDBTypeDefinitionSource)
  | { kind: "auth"; name: string };

function generatedOperations(
  type: TailorDBType,
  namespaceOperations: GqlOperations | undefined,
): string[] {
  const { aggregation, bulkUpsert, gqlOperations = namespaceOperations } = type.settings;
  const isOn = (operation: keyof GqlOperations) => gqlOperations?.[operation] !== false;
  const single = inflection.camelize(type.name, true);
  const plural = inflection.camelize(type.pluralForm, true);
  const pluralSuffix = inflection.camelize(plural);
  const hasUnique =
    Object.values(type.fields).some((field) => field.config.unique) ||
    Object.values(type.indexes ?? {}).some((index) => index.unique);

  const queries = [
    single,
    plural,
    ...(hasUnique ? [`${single}By`] : []),
    ...(aggregation ? [`aggregate${pluralSuffix}`] : []),
  ];
  const mutations = [
    ...(["create", "update", "delete"] as const)
      .filter(isOn)
      .map((operation) => `${operation}${type.name}`),
    ...(bulkUpsert && (isOn("create") || isOn("update"))
      ? [`bulkUpsert${pluralSuffix}`, `bulkUpsert${pluralSuffix}By`]
      : []),
  ];
  return [
    ...(isOn("read") ? queries.map((name) => `query ${name}`) : []),
    ...mutations.map((name) => `mutation ${name}`),
  ];
}

function describeGeneratedFor(generatedFor: GeneratedFor): string {
  if (generatedFor.kind === "auth") return `Auth service "${generatedFor.name}"`;
  const { name, namespace, file, source } = generatedFor;
  const location = file === undefined ? "" : ` in ${path.relative(process.cwd(), file)}`;
  const origin = source === undefined ? "" : `, ${source}`;
  return `table "${name}"${location} (namespace "${namespace}"${origin})`;
}

/**
 * Assert that no resolver has the name of an operation the Platform generates in the GraphQL schema
 * of the same application.
 * @param params - The config and its loaded services
 * @throws CLIError coded `RESOLVER_NAME_CONFLICT`, listing every conflict
 */
export function assertNoResolverNameConflicts(params: AssertNoResolverNameConflictsParams): void {
  const { config, tailorDBServices, resolverServices, authServices } = params;
  const resolvers = resolverServices
    .flatMap((service) =>
      Object.entries(service.resolvers).map(([file, { operation, name }]) => ({
        operation,
        name,
        namespace: service.namespace,
        file,
        pluginId: service.pluginIdByFile[file],
      })),
    )
    .toSorted((a, b) => compareCodePoints(`${a.operation} ${a.name}`, `${b.operation} ${b.name}`));
  if (resolvers.length === 0) return;

  const generated = [
    ...tailorDBServices.flatMap(({ namespace, config: { gqlOperations }, types, typeSourceInfo }) =>
      Object.values(types).map((type) => ({
        operations: generatedOperations(type, gqlOperations),
        generatedFor: {
          kind: "tailordb-type",
          name: type.name,
          namespace,
          ...tailorDBTypeDefinitionSource(typeSourceInfo[type.name]),
        } satisfies GeneratedFor,
      })),
    ),
    ...authServices
      .filter((service) => service.config.userProfile !== undefined)
      .map((service) => ({
        operations: ["query me"],
        generatedFor: { kind: "auth", name: service.config.name } satisfies GeneratedFor,
      })),
  ];
  const servedTogether = (resolverNamespace: string, generatedFor: GeneratedFor) =>
    !("apps" in config) ||
    Object.values(config.apps).some(
      (app) =>
        app.resolver.includes(resolverNamespace) &&
        (generatedFor.kind === "auth"
          ? app.auth === generatedFor.name
          : app.db.includes(generatedFor.namespace)),
    );

  const conflicts = resolvers.flatMap((resolver) =>
    generated
      .filter(
        ({ operations, generatedFor }) =>
          operations.includes(`${resolver.operation} ${resolver.name}`) &&
          servedTogether(resolver.namespace, generatedFor),
      )
      .map(({ generatedFor }) => ({ ...resolver, generatedFor })),
  );
  if (conflicts.length === 0) return;

  const hasTable = conflicts.some(({ generatedFor }) => generatedFor.kind === "tailordb-type");
  throw CLIError({
    code: "RESOLVER_NAME_CONFLICT",
    message: [
      "Resolver names conflict with generated GraphQL operations:",
      ...conflicts.map(({ operation, name, namespace, file, pluginId, generatedFor }) => {
        const origin = pluginId === undefined ? "" : `, plugin ${pluginId}`;
        return `  - ${operation} "${name}" in ${path.relative(process.cwd(), file)} (namespace "${namespace}"${origin}): generated for ${describeGeneratedFor(generatedFor)}`;
      }),
    ].join("\n"),
    suggestion: hasTable
      ? "Rename each resolver, or turn the table's operation off in its `.features()` or in the namespace's `gqlOperations`. A table's `gqlOperations` replaces the namespace's, so repeat what that one turns off."
      : "Rename each resolver.",
    context: { conflicts },
  });
}
