import { Code, ConnectError } from "@connectrpc/connect";
import pLimit from "p-limit";
import { CLIError } from "#/cli/errors/errors";
import { reportWarning } from "#/cli/errors/warnings";
import { isRequestFailure, type OperatorClient } from "#/cli/platform/client";
import { formatTimestamp } from "#/cli/ui/format";
import type { FieldTransformer } from "#/cli/ui/logger";
import type { Workspace } from "@tailor-platform/tailor-proto/workspace_resource_pb";

export interface WorkspaceInfo {
  id: string;
  name: string;
  folderName?: string | undefined;
  organizationId: string;
  folderId?: string | undefined;
  region: string;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export interface WorkspaceDetails extends WorkspaceInfo {
  deleteProtection: boolean;
  folderId: string;
}

export const workspaceInfo = (workspace: Workspace, folderName?: string): WorkspaceInfo => {
  if (!workspace.organizationId) {
    throw CLIError({
      code: "WORKSPACE_ORGANIZATION_MISSING",
      message: `Workspace ${workspace.id} has no organization.`,
    });
  }
  const info = {
    id: workspace.id,
    name: workspace.name,
    region: workspace.region,
    organizationId: workspace.organizationId,
    ...(workspace.folderId ? { folderId: workspace.folderId } : {}),
    createdAt: formatTimestamp(workspace.createTime),
    updatedAt: formatTimestamp(workspace.updateTime),
  };
  return folderName ? { ...info, folderName } : info;
};

const workspaceDetails = (workspace: Workspace, folderName?: string): WorkspaceDetails => {
  return {
    ...workspaceInfo(workspace, folderName),
    deleteProtection: workspace.deleteProtection,
    organizationId: workspace.organizationId,
    folderId: workspace.folderId,
  };
};

export async function resolveWorkspaceFolderName(
  client: OperatorClient,
  workspace: Workspace,
): Promise<string | undefined> {
  if (!workspace.organizationId || !workspace.folderId) return undefined;

  try {
    const response = await client.getOrganizationFolder({
      organizationId: workspace.organizationId,
      folderId: workspace.folderId,
    });

    return response.folder?.name || undefined;
  } catch (error) {
    if (!isRequestFailure(error)) throw error;
    if (
      error instanceof ConnectError &&
      (error.code === Code.NotFound || error.code === Code.PermissionDenied)
    ) {
      return undefined;
    }
    reportWarning({
      type: "workspaceFolderNameUnresolved",
      message: `Failed to resolve workspace folder name: ${error}`,
      context: {
        organizationId: workspace.organizationId,
        folderId: workspace.folderId,
        error: String(error),
      },
    });
    return undefined;
  }
}

function createWorkspaceFolderNameResolver(client: OperatorClient) {
  const cache = new Map<string, Promise<string | undefined>>();

  return (workspace: Workspace): Promise<string | undefined> => {
    if (!workspace.organizationId || !workspace.folderId) return Promise.resolve(undefined);

    const cacheKey = `${workspace.organizationId}/${workspace.folderId}`;
    const cached = cache.get(cacheKey);
    if (cached) return cached;

    const promise = resolveWorkspaceFolderName(client, workspace);
    cache.set(cacheKey, promise);
    return promise;
  };
}

export async function workspaceInfoWithFolderName(
  client: OperatorClient,
  workspace: Workspace,
): Promise<WorkspaceInfo> {
  const folderName = await resolveWorkspaceFolderName(client, workspace);
  return workspaceInfo(workspace, folderName);
}

export async function workspaceDetailsWithFolderName(
  client: OperatorClient,
  workspace: Workspace,
): Promise<WorkspaceDetails> {
  const folderName = await resolveWorkspaceFolderName(client, workspace);
  return workspaceDetails(workspace, folderName);
}

export async function workspaceInfosWithFolderNames(
  client: OperatorClient,
  workspaces: Workspace[],
): Promise<WorkspaceInfo[]> {
  const resolveFolderName = createWorkspaceFolderNameResolver(client);
  const limit = pLimit(5);
  return Promise.all(
    workspaces.map((workspace) =>
      limit(async () => workspaceInfo(workspace, await resolveFolderName(workspace))),
    ),
  );
}

export function workspaceDisplayName(workspace: Pick<WorkspaceInfo, "name" | "folderName">) {
  return workspace.folderName ? `${workspace.folderName}/${workspace.name}` : workspace.name;
}

export function createWorkspaceNameTransformer(
  nameKey: string,
  folderNameKey: string,
): NonNullable<FieldTransformer> {
  return (value: unknown, item: object): string => {
    const workspace = item as Record<string, unknown>;
    const name = workspace[nameKey];
    const folderName = workspace[folderNameKey];
    if (typeof name === "string" && typeof folderName === "string") {
      return workspaceDisplayName({ name, folderName });
    }
    return String(value ?? "");
  };
}

export const workspaceNameTransformer = createWorkspaceNameTransformer("name", "folderName");
