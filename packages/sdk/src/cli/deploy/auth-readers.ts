import { fetchAllTolerant, getOrNull, type OperatorClient } from "#/cli/platform/client";

/**
 * List every machine user of an auth namespace, treating a namespace that does not exist yet as empty.
 * @param client - Operator client
 * @param workspaceId - Workspace to query
 * @param authNamespace - Auth namespace to list machine users of
 * @returns Machine users of the namespace
 */
export async function listAuthMachineUsersTolerant(
  client: OperatorClient,
  workspaceId: string,
  authNamespace: string,
) {
  return await fetchAllTolerant(async (pageToken, pageSize) => {
    const { machineUsers, nextPageToken } = await client.listAuthMachineUsers({
      workspaceId,
      authNamespace,
      pageToken,
      pageSize,
    });
    return [machineUsers, nextPageToken];
  });
}

/**
 * List every IdP config of an auth namespace, treating a namespace that does not exist yet as empty.
 * @param client - Operator client
 * @param workspaceId - Workspace to query
 * @param namespaceName - Auth namespace to list IdP configs of
 * @returns IdP configs of the namespace
 */
export async function listAuthIDPConfigsTolerant(
  client: OperatorClient,
  workspaceId: string,
  namespaceName: string,
) {
  return await fetchAllTolerant(async (pageToken, pageSize) => {
    const { idpConfigs, nextPageToken } = await client.listAuthIDPConfigs({
      workspaceId,
      namespaceName,
      pageToken,
      pageSize,
    });
    return [idpConfigs, nextPageToken];
  });
}

/**
 * Fetch the SCIM config of an auth namespace, treating a namespace or config that does not exist as absent.
 * @param client - Operator client
 * @param workspaceId - Workspace to query
 * @param namespaceName - Auth namespace to fetch the SCIM config of
 * @returns SCIM config of the namespace, or undefined when it has none
 */
export async function getAuthSCIMConfigOrNull(
  client: OperatorClient,
  workspaceId: string,
  namespaceName: string,
) {
  const response = await getOrNull(() => client.getAuthSCIMConfig({ workspaceId, namespaceName }));
  return response?.scimConfig;
}

/**
 * Fetch the SCIM resources of an auth namespace, treating a namespace without them as empty.
 * @param client - Operator client
 * @param workspaceId - Workspace to query
 * @param namespaceName - Auth namespace to fetch the SCIM resources of
 * @returns SCIM resources of the namespace
 */
export async function getAuthSCIMResourcesOrEmpty(
  client: OperatorClient,
  workspaceId: string,
  namespaceName: string,
) {
  const response = await getOrNull(() =>
    client.getAuthSCIMResources({ workspaceId, namespaceName }),
  );
  return response?.scimResources ?? [];
}

/**
 * Fetch the user profile config of an auth namespace, treating a namespace or config that does not exist as absent.
 * @param client - Operator client
 * @param workspaceId - Workspace to query
 * @param namespaceName - Auth namespace to fetch the user profile config of
 * @returns User profile config of the namespace, or undefined when it has none
 */
export async function getUserProfileConfigOrNull(
  client: OperatorClient,
  workspaceId: string,
  namespaceName: string,
) {
  const response = await getOrNull(() =>
    client.getUserProfileConfig({ workspaceId, namespaceName }),
  );
  return response?.userProfileProviderConfig;
}

/**
 * Fetch the tenant config of an auth namespace, treating a namespace or config that does not exist as absent.
 * @param client - Operator client
 * @param workspaceId - Workspace to query
 * @param namespaceName - Auth namespace to fetch the tenant config of
 * @returns Tenant config of the namespace, or undefined when it has none
 */
export async function getTenantConfigOrNull(
  client: OperatorClient,
  workspaceId: string,
  namespaceName: string,
) {
  const response = await getOrNull(() => client.getTenantConfig({ workspaceId, namespaceName }));
  return response?.tenantProviderConfig;
}
