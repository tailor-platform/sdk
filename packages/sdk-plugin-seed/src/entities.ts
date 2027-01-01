import type { SeedContext, SeedIdpUserContext } from "@tailor-platform/sdk/cli";

const IDP_USER_ENTITY = "_User";

/** A built-in IdP whose users the config seeds, with the name they go by in seed data. */
export type SeedIdp = SeedIdpUserContext & { entityName: string };

/**
 * The built-in IdPs whose users the config seeds.
 * @param context - Seed context of the project
 * @returns Each IdP's seeding context with its entity name
 */
export function seededIdps(context: Pick<SeedContext, "idpUser" | "idpUsers">): SeedIdp[] {
  const idps = context.idpUsers ?? (context.idpUser ? [context.idpUser] : []);
  return idps.map((idp) => ({ ...idp, entityName: idp.entityName ?? IDP_USER_ENTITY }));
}

/**
 * Whether an entity name stands for the users of an IdP: `_User`, or `<idp>._User`.
 * @param entity - Entity name
 * @returns Whether the entity holds IdP users
 */
export function isIdpUserEntity(entity: string): boolean {
  return entity === IDP_USER_ENTITY || entity.endsWith(`.${IDP_USER_ENTITY}`);
}

export interface SelectEntitiesOptions {
  /** Table names per TailorDB namespace. */
  namespaceTables: Record<string, string[]>;
  /** Entity names of the IdP `_User` records the config seeds. */
  idpEntities: readonly string[];
  /** Namespace filter (mutually exclusive with `entities`). */
  namespace?: string | undefined;
  /** Explicit entity names to process (mutually exclusive with `namespace`). */
  entities: string[];
  /** Whether to exclude the IdP `_User` entities. */
  skipIdp: boolean;
  skipIdpWasExplicit?: boolean | undefined;
}

export interface EntitySelection {
  /** Entities to process, or null when everything is processed. */
  entitiesToProcess: string[] | null;
  /** Whether the resolved selection contains at least one entity. */
  hasEntitiesToProcess: boolean;
  /** Non-fatal notes about the selection (e.g. redundant flags). */
  warnings: string[];
}

/**
 * Resolve which entities a seed run should process from the namespace/entity
 * filters, mirroring the selection rules of the generated seed script.
 * @param options - Selection filters and available entities
 * @returns The resolved selection and any warnings
 */
export function selectEntities(options: SelectEntitiesOptions): EntitySelection {
  const { namespaceTables, idpEntities, namespace, entities, skipIdp, skipIdpWasExplicit } =
    options;
  const tables = Object.values(namespaceTables).flat();
  const allEntities = [...tables, ...idpEntities];
  const warnings: string[] = [];

  if (namespace && entities.length > 0) {
    throw new Error("Options --namespace and entity names are mutually exclusive.");
  }

  if (skipIdp && skipIdpWasExplicit && namespace) {
    warnings.push(
      "--skip-idp is redundant with --namespace (namespace filtering already excludes _User).",
    );
  }

  let entitiesToProcess: string[] | null = null;

  if (namespace) {
    const tablesInNamespace = namespaceTables[namespace];
    if (!tablesInNamespace || tablesInNamespace.length === 0) {
      const available = Object.keys(namespaceTables).join(", ");
      throw new Error(
        `No entities found in namespace "${namespace}". Available namespaces: ${available}`,
      );
    }
    entitiesToProcess = tablesInNamespace;
  }

  if (entities.length > 0) {
    const notFoundEntities = entities.filter((entity) => !allEntities.includes(entity));
    if (notFoundEntities.length > 0) {
      throw new Error(
        `The following entities were not found: ${notFoundEntities.join(", ")}. ` +
          `Available entities: ${allEntities.join(", ")}`,
      );
    }
    entitiesToProcess = entities;
  }

  if (skipIdp) {
    entitiesToProcess = (entitiesToProcess ?? tables).filter(
      (entity) => !idpEntities.includes(entity),
    );
  }

  return {
    entitiesToProcess,
    hasEntitiesToProcess: (entitiesToProcess ?? allEntities).length > 0,
    warnings,
  };
}
