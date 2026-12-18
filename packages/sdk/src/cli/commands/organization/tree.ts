import { arg } from "@politty/zod";
import { z } from "zod";
import { positiveIntArg } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { CLIError } from "#/cli/errors/errors";
import { withCallSignal } from "#/cli/platform/call-signal";
import { fetchAll, type OperatorClient } from "#/cli/platform/client";
import { loadAccessToken } from "#/cli/platform/context";
import { cliDeps, defaultCliDeps } from "#/cli/platform/deps";
import { loadOperatorClient } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";
import { listOrganizations, listOrganizationsWith } from "./list";
import type { UserOrganizationInfo } from "./transform";

interface TreeNode {
  name: string;
  children: TreeNode[];
}

export interface OrganizationTreeOptions {
  organizationId?: string | undefined;
  depth?: number | undefined;
  /** Stops the call, rejecting with the signal's reason. */
  signal?: AbortSignal | undefined;
}

/** An organization and its folder tree, as {@link organizationTree} returns it. */
export interface OrganizationTreeInfo {
  organizationId: string;
  organizationName: string;
  folders: FolderTreeInfo[];
}

/** A folder and its subfolders in an {@link OrganizationTreeInfo}. */
export interface FolderTreeInfo {
  id: string;
  name: string;
  children: FolderTreeInfo[];
}

async function fetchChildFolders(
  client: OperatorClient,
  organizationId: string,
  parentFolderId: string,
  currentDepth: number,
  maxDepth: number | undefined,
): Promise<TreeNode[]> {
  if (maxDepth !== undefined && currentDepth >= maxDepth) {
    return [];
  }

  const folders = await fetchAll(async (pageToken, maxPageSize) => {
    const response = await client.listOrganizationFolders({
      organizationId,
      parentFolderId,
      pageToken,
      pageSize: maxPageSize,
    });
    return [response.folders, response.nextPageToken];
  });

  const nodes: TreeNode[] = [];
  for (const folder of folders) {
    const children = folder.hasChildren
      ? await fetchChildFolders(client, organizationId, folder.id, currentDepth + 1, maxDepth)
      : [];
    nodes.push({ name: folder.name, children });
  }
  return nodes;
}

async function buildFolderTreeJson(
  client: OperatorClient,
  organizationId: string,
  parentFolderId: string,
  currentDepth: number,
  maxDepth: number | undefined,
): Promise<FolderTreeInfo[]> {
  if (maxDepth !== undefined && currentDepth >= maxDepth) {
    return [];
  }

  const folders = await fetchAll(async (pageToken, maxPageSize) => {
    const response = await client.listOrganizationFolders({
      organizationId,
      parentFolderId,
      pageToken,
      pageSize: maxPageSize,
    });
    return [response.folders, response.nextPageToken];
  });

  const result: FolderTreeInfo[] = [];
  for (const folder of folders) {
    const children = folder.hasChildren
      ? await buildFolderTreeJson(client, organizationId, folder.id, currentDepth + 1, maxDepth)
      : [];
    result.push({ id: folder.id, name: folder.name, children });
  }
  return result;
}

function renderTree(nodes: TreeNode[], prefix: string): string {
  let output = "";
  for (const [i, node] of nodes.entries()) {
    const isLast = i === nodes.length - 1;
    const connector = isLast ? "\u2514\u2500\u2500 " : "\u251c\u2500\u2500 ";
    const childPrefix = isLast ? "    " : "\u2502   ";
    output += `${prefix}${connector}${node.name}\n`;
    if (node.children.length > 0) {
      output += renderTree(node.children, prefix + childPrefix);
    }
  }
  return output;
}

async function buildOrgTree(
  client: OperatorClient,
  org: UserOrganizationInfo,
  depth: number | undefined,
): Promise<string> {
  const children = await fetchChildFolders(client, org.organizationId, org.rootFolderId, 0, depth);
  let output = `${org.organizationName}\n`;
  output += renderTree(children, "");
  return output;
}

/**
 * Display a tree view of organizations and their folder hierarchy.
 * @param options - Tree display options
 * @returns Organization tree as structured data
 */
export async function organizationTree(
  options?: OrganizationTreeOptions,
): Promise<OrganizationTreeInfo[]> {
  return await withCallSignal(options?.signal, async (call) => {
    const client = await loadOperatorClient(defaultCliDeps, { call });

    let orgs: UserOrganizationInfo[];
    if (options?.organizationId) {
      orgs = (await listOrganizations({ signal: call.signal })).filter(
        (o) => o.organizationId === options.organizationId,
      );
      if (orgs.length === 0) {
        throw CLIError({
          code: "ORGANIZATION_NOT_FOUND",
          message: `Organization "${options.organizationId}" not found.`,
        });
      }
    } else {
      orgs = await listOrganizations({ signal: call.signal });
    }

    const depth = options?.depth;

    const jsonResult: OrganizationTreeInfo[] = [];
    for (const org of orgs) {
      const folders = await buildFolderTreeJson(
        client,
        org.organizationId,
        org.rootFolderId,
        0,
        depth,
      );
      jsonResult.push({
        organizationId: org.organizationId,
        organizationName: org.organizationName,
        folders,
      });
    }

    return jsonResult;
  });
}

export const treeCommand = defineAppCommand({
  name: "tree",
  description: "Display organization folder hierarchy as a tree.",
  args: z.strictObject({
    "organization-id": arg(z.string().optional(), {
      alias: "o",
      description: "Organization ID (show all if omitted)",
      env: "TAILOR_PLATFORM_ORGANIZATION_ID",
    }),
    depth: arg(positiveIntArg.optional(), {
      alias: "d",
      description: "Maximum folder depth to display",
    }),
  }),
  run: async (args) => {
    const deps = cliDeps(args);
    const accessToken = await loadAccessToken();
    const client = await deps.initOperatorClient(accessToken);

    let orgs: UserOrganizationInfo[];
    if (args["organization-id"]) {
      orgs = (await listOrganizationsWith(deps)).filter(
        (o) => o.organizationId === args["organization-id"],
      );
      if (orgs.length === 0) {
        throw CLIError({
          code: "ORGANIZATION_NOT_FOUND",
          message: `Organization "${args["organization-id"]}" not found.`,
        });
      }
    } else {
      orgs = await listOrganizationsWith(deps);
    }

    if (logger.jsonMode) {
      const jsonResult: OrganizationTreeInfo[] = [];
      for (const org of orgs) {
        const folders = await buildFolderTreeJson(
          client,
          org.organizationId,
          org.rootFolderId,
          0,
          args.depth,
        );
        jsonResult.push({
          organizationId: org.organizationId,
          organizationName: org.organizationName,
          folders,
        });
      }
      logger.out(jsonResult);
      return;
    }

    const trees: string[] = [];
    for (const org of orgs) {
      trees.push(await buildOrgTree(client, org, args.depth));
    }

    logger.log(trees.join("\n"));
  },
});
