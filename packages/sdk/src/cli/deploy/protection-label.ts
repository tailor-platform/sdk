import { fetchAll, type OperatorClient } from "#/cli/platform/client";
import type { ManagedResourceType } from "./managed-resource-type";

/** Label a tool puts on a resource it manages itself, so that deploy and remove leave it alone. */
export const sdkKeepLabelKey = "sdk-keep";
const sdkKeepLabelValue = "true";

/** A protected resource that a deploy or removal leaves in place. */
export type KeptResource = {
  resourceType: ManagedResourceType;
  name: string;
  /** The namespace the resource is in, such as a TailorDB table's */
  namespace?: string;
};

/**
 * Whether a resource carries the label that protects it from deploy and remove.
 * @param labels - Labels of the resource
 * @returns Whether the resource is protected
 */
export function isProtected(labels: Record<string, string> | undefined): boolean {
  return labels?.[sdkKeepLabelKey] === sdkKeepLabelValue;
}

/**
 * The protected resources of a workspace. A path names a resource by its TRN without
 * `trn:v1:workspace:<id>:`, such as `vault:api-keys:secret:token`.
 */
export interface ProtectedResources {
  /** Whether the resource at `path` itself carries the label. */
  has(path: string): boolean;
  /** Whether the resource at `path`, or one that contains it, carries the label. */
  covers(path: string): boolean;
  /** The TRNs of the labelled resources among the resource at `path` and those inside it. */
  within(path: string): string[];
}

const TRN_PREFIX_SEGMENTS = 4;

export function tailorDBTablePath(namespace: string, table: string): `tailordb:${string}` {
  return `tailordb:${namespace}:type:${table}`;
}

export function tailorDBGqlPermissionPath(namespace: string, table: string): `tailordb:${string}` {
  return `${tailorDBTablePath(namespace, table)}:gql_permission`;
}

/**
 * Index protected resources by path.
 * @param trns - TRNs of the resources that carry the label
 * @returns The protected resources
 */
export function protectedResources(trns: Iterable<string>): ProtectedResources {
  const trnByPath = new Map(
    [...trns].map((trn) => [trn.split(":").slice(TRN_PREFIX_SEGMENTS).join(":"), trn]),
  );
  return {
    has: (path) => trnByPath.has(path),
    covers: (path) => {
      const segments = path.split(":");
      return segments.some((_, index) => trnByPath.has(segments.slice(0, index + 1).join(":")));
    },
    within: (path) =>
      [...trnByPath].flatMap(([other, trn]) => (`${other}:`.startsWith(`${path}:`) ? [trn] : [])),
  };
}

/**
 * Read which resources of a workspace carry the label that protects them.
 * @param client - Operator client instance
 * @param workspaceId - Workspace ID
 * @returns The protected resources
 */
export async function fetchProtectedResources(
  client: Pick<OperatorClient, "listMetadata">,
  workspaceId: string,
): Promise<ProtectedResources> {
  const labelled = await fetchAll(async (pageToken, maxPageSize) => {
    const { results, nextPageToken } = await client.listMetadata({
      workspaceId,
      labels: { [sdkKeepLabelKey]: sdkKeepLabelValue },
      pageToken,
      pageSize: maxPageSize,
    });
    return [results, nextPageToken];
  });
  return protectedResources(labelled.map(({ trn }) => trn));
}
