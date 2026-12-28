import { sortBy, uniqBy } from "es-toolkit/array";
import { CLIError } from "#/cli/errors/errors";
import { styles } from "#/cli/ui/logger";
import { deploymentPlanResults, type PlannedDeployment, type PlanResults } from "./apply-phases";
import { MANAGED_RESOURCE_LABELS } from "./managed-resource-type";
import {
  MANAGED_RESOURCE_TYPES,
  MANAGED_RESOURCES,
  managedResourceRef,
  type ManagedResource,
  type ManagedResourceItem,
} from "./managed-resources";
import {
  type KeptResource,
  type ProtectedResources,
  sdkKeepLabelKey,
  tailorDBTablePath,
} from "./protection-label";

type ProtectedParent = KeptResource & { contains: string[] };

/**
 * Describe a protected resource for a message or a listing.
 * @param resource - The resource
 * @returns Its label and name, with its namespace unless the name already starts with it
 */
export function describeKeptResource(resource: KeptResource): string {
  const { resourceType, name, namespace } = resource;
  const inNamespace =
    namespace === undefined || name.startsWith(`${namespace}/`) ? "" : ` in "${namespace}"`;
  return `${MANAGED_RESOURCE_LABELS[resourceType]} "${name}"${inNamespace}`;
}

/**
 * List the protected resources left in place, as the plan and `tailor remove` print them.
 * @param kept - The protected resources
 * @returns A heading and one line per resource, or no lines when there are none
 */
export function keptResourceLines(kept: ReadonlyArray<KeptResource>): string[] {
  if (kept.length === 0) return [];
  return [
    styles.bold(`Protected resources (kept - "${sdkKeepLabelKey}" label):`),
    ...kept.map((resource) => `  ${styles.dim("○")} ${describeKeptResource(resource)}`),
  ];
}

/**
 * Build the error for protected resources that a command would write.
 * @param resources - The resources that carry the label
 * @param suggestion - How to go on without removing the label, when there is a way
 * @returns The error to throw
 */
export function protectedResourceConflictError(
  resources: KeptResource[],
  suggestion?: string,
): CLIError {
  return CLIError({
    code: "PROTECTED_RESOURCE_CONFLICT",
    message: [
      `This command would manage resources that the "${sdkKeepLabelKey}" label protects:`,
      ...resources.map((resource) => `- ${describeKeptResource(resource)}`),
    ].join("\n"),
    suggestion: [
      suggestion,
      `To let the SDK manage a resource instead, remove its "${sdkKeepLabelKey}" label.`,
    ]
      .filter(Boolean)
      .join(" "),
    context: { resources },
  });
}

/**
 * Build the error for resources to delete that contain protected ones.
 * @param resources - The resources to delete, each with the TRNs of the protected ones inside it
 * @returns The error to throw
 */
export function protectedResourceParentError(resources: ProtectedParent[]): CLIError {
  return CLIError({
    code: "PROTECTED_RESOURCE_PARENT_DELETED",
    message: [
      `Resources to delete contain resources that the "${sdkKeepLabelKey}" label protects:`,
      ...resources.map(
        (resource) =>
          `- ${describeKeptResource(resource)} contains ${resource.contains.join(", ")}`,
      ),
    ].join("\n"),
    suggestion: `To keep each containing resource, put the "${sdkKeepLabelKey}" label on it too or, for a deploy, keep it in the config. To delete it, first delete the protected resources with the tool that manages them, or remove their "${sdkKeepLabelKey}" label.`,
    context: { resources },
  });
}

/**
 * Leave protected resources out of the planned deletions, in place. Call it once the deletions are
 * otherwise final and before anything is checked against them.
 *
 * Fails when a change set holds a protected resource that a config declares, also an unchanged one,
 * and when a resource to delete contains one.
 * @param plans - Plan results of each deployment
 * @param protection - The protected resources of the workspace
 * @returns The protected resources each deployment leaves in place
 */
export function keepProtectedResources(
  plans: ReadonlyArray<PlanResults>,
  protection: ProtectedResources,
): KeptResource[][] {
  const checked = plans.map((results) => checkProtectedResources(results, protection));
  const conflicts = checked.flatMap((plan) => plan.conflicts);
  if (conflicts.length > 0) {
    throw protectedResourceConflictError(
      conflicts,
      "Rename each one in the config, or remove it from the config and the pending migrations.",
    );
  }
  const parents = checked.flatMap((plan) => plan.parents);
  if (parents.length > 0) throw protectedResourceParentError(parents);
  return checked.map(({ kept }) => kept);
}

type ProtectionCheck = {
  conflicts: KeptResource[];
  parents: ProtectedParent[];
  kept: KeptResource[];
};

function checkProtectedResources(
  results: PlanResults,
  protection: ProtectedResources,
): ProtectionCheck {
  const conflicts: KeptResource[] = [];
  const parents: ProtectedParent[] = [];
  const kept = Object.values(results).flatMap((plan) => plan.kept);

  for (const resourceType of MANAGED_RESOURCE_TYPES) {
    const resource: ManagedResource = MANAGED_RESOURCES[resourceType];
    const { trnPath } = resource;
    if (trnPath === false) continue;
    const describe = (item: ManagedResourceItem) => {
      const { name, namespace } = managedResourceRef(resourceType, item);
      return {
        ref: { resourceType, name, ...(namespace !== undefined && { namespace }) },
        path: trnPath(name, namespace ?? ""),
        deletedWith: resource.deletesWith?.(name, namespace ?? "") ?? [],
      };
    };
    const { creates, updates, replaces, unchanged, deletes } = resource.changeSetOf(results);
    const deletedPaths = new Set(deletes.map((item) => describe(item).path));
    const declared = [
      ...[...updates, ...replaces, ...unchanged].map(describe),
      ...creates.map(describe).filter(({ path }) => deletedPaths.has(path)),
    ];
    conflicts.push(...declared.filter(({ path }) => protection.has(path)).map(({ ref }) => ref));

    const remaining = deletes.filter((item) => {
      const { ref, path, deletedWith } = describe(item);
      if (protection.covers(path)) {
        kept.push(ref);
        return false;
      }
      const contains = [path, ...deletedWith].flatMap((parent) => protection.within(parent));
      if (contains.length > 0) parents.push({ ...ref, contains });
      return true;
    });
    deletes.splice(0, deletes.length, ...remaining);
  }

  for (const { namespace, name } of results.tailorDB.context.tablesWrittenByMigrations) {
    if (protection.within(tailorDBTablePath(namespace, name)).length > 0) {
      conflicts.push({ resourceType: "tailordb.type", name, namespace });
    }
  }
  return { conflicts: uniqueResources(conflicts), parents, kept: inListingOrder(kept) };
}

function uniqueResources(resources: KeptResource[]): KeptResource[] {
  return uniqBy(resources, ({ resourceType, namespace, name }) =>
    JSON.stringify([resourceType, namespace, name]),
  );
}

function inListingOrder(kept: KeptResource[]): KeptResource[] {
  return sortBy(kept, [
    ({ resourceType }) => MANAGED_RESOURCE_TYPES.indexOf(resourceType),
    ({ namespace }) => namespace ?? "",
    "name",
  ]);
}

/**
 * Leave protected resources out of the deletions of planned deployments, as
 * {@link keepProtectedResources} does, and record them on each deployment.
 * @param deployments - Planned deployments of this run, whose deletions are otherwise final
 * @param protection - The protected resources of the workspace
 * @returns The deployments, each with the protected resources it leaves in place
 */
export function keepProtectedResourcesOf(
  deployments: ReadonlyArray<PlannedDeployment>,
  protection: ProtectedResources,
): PlannedDeployment[] {
  const kept = keepProtectedResources(deployments.map(deploymentPlanResults), protection);
  return deployments.map((deployment, index) => ({
    ...deployment,
    // A plan reused from before a rebuild no longer holds the deletions it left out then.
    kept: inListingOrder(uniqueResources([...deployment.kept, ...(kept[index] ?? [])])),
  }));
}
