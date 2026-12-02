/**
 * Global teardown for e2e tests - cleans up workspaces and temp dirs even if tests fail
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resolveWorkspaceCreationLocation } from "../src/cli/commands/workspace/create";
import { writeWorkspaceExpiry } from "../src/cli/commands/workspace/expiry";
import { initOperatorClient, type OperatorClient } from "../src/cli/shared/client";
import { loadAccessToken } from "../src/cli/shared/context";

// e2e must authenticate as the machine user from `tailor login --machine-user`,
// never as the developer's locally configured profile.
delete process.env.TAILOR_PLATFORM_PROFILE;

/** Time a test or hook allows for creating a workspace while sibling suites contend for the Platform. */
export const WORKSPACE_CREATION_ALLOWANCE_MS = 180_000;

const TRACKING_DIR = path.join(os.tmpdir(), "e2e-workspaces");
const TEMPDIR_TRACKING_DIR = path.join(os.tmpdir(), "e2e-tempdirs");
const WORKSPACE_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Track a workspace ID for cleanup in globalTeardown and record its prune expiry.
 * Deletes the workspace and rethrows when the expiry cannot be recorded.
 * @param client - Operator client that created the workspace
 * @param workspaceId - The workspace ID to track
 */
export async function trackWorkspace(client: OperatorClient, workspaceId: string): Promise<void> {
  const trackingFile = path.join(TRACKING_DIR, workspaceId);
  fs.mkdirSync(TRACKING_DIR, { recursive: true });
  fs.writeFileSync(trackingFile, "");
  try {
    await writeWorkspaceExpiry(client, workspaceId, new Date(Date.now() + WORKSPACE_TTL_MS));
  } catch (e) {
    try {
      await client.deleteWorkspace({ workspaceId });
      fs.rmSync(trackingFile, { force: true });
    } catch (deleteError) {
      console.warn(`[e2e] Could not delete workspace ${workspaceId}`, deleteError);
    }
    throw e;
  }
}

/**
 * Track a temp directory for cleanup in globalTeardown
 * @param tempDir - The temp directory path to track
 */
export function trackTempDir(tempDir: string): void {
  fs.mkdirSync(TEMPDIR_TRACKING_DIR, { recursive: true });
  // Use base64 to encode path as filename
  const encoded = Buffer.from(tempDir).toString("base64url");
  fs.writeFileSync(path.join(TEMPDIR_TRACKING_DIR, encoded), tempDir);
}

/**
 * Resolve the organization and folder for e2e test workspaces.
 * Environment variables win; without them the user's defaults from `tailor user update` apply.
 * @returns Organization and folder IDs, undefined when neither source provides one
 */
export async function resolveE2EWorkspaceLocation(): Promise<{
  organizationId: string | undefined;
  folderId: string | undefined;
}> {
  const { organizationId, folderId } = await resolveWorkspaceCreationLocation({
    organizationId: process.env.TAILOR_PLATFORM_ORGANIZATION_ID || undefined,
    folderId: process.env.TAILOR_PLATFORM_FOLDER_ID || undefined,
  });
  return { organizationId, folderId };
}

/**
 * Resolve the workspace region for e2e tests.
 * @param client - Operator client
 * @returns Workspace region
 */
async function resolveE2EWorkspaceRegion(client: OperatorClient): Promise<string> {
  const configuredRegion = process.env.TAILOR_PLATFORM_WORKSPACE_REGION;
  if (configuredRegion) {
    return configuredRegion;
  }

  const regionsResp = await client.listAvailableWorkspaceRegions({});
  const region = regionsResp.regions[0];
  if (!region) {
    throw new Error("No available regions found");
  }
  return region;
}

type WorkspacePlacement = { workspaceRegion: string } & Awaited<
  ReturnType<typeof resolveE2EWorkspaceLocation>
>;

/**
 * Create a workspace without delete protection and track it for cleanup.
 * @param client - Operator client
 * @param workspaceName - Name of the workspace, such as one from `e2eWorkspaceName`
 * @param placement - Region, organization and folder; the e2e defaults when omitted
 * @returns ID of the created workspace
 */
export async function createTrackedWorkspace(
  client: OperatorClient,
  workspaceName: string,
  placement?: WorkspacePlacement,
): Promise<string> {
  const { workspaceRegion, organizationId, folderId } = placement ?? {
    workspaceRegion: await resolveE2EWorkspaceRegion(client),
    ...(await resolveE2EWorkspaceLocation()),
  };
  console.log(`Creating workspace "${workspaceName}" in region "${workspaceRegion}"...`);
  const { workspace } = await client.createWorkspace({
    workspaceName,
    workspaceRegion,
    deleteProtection: false,
    organizationId,
    folderId,
  });
  const workspaceId = workspace!.id;
  await trackWorkspace(client, workspaceId);
  console.log(`Workspace created: ${workspaceId}`);
  return workspaceId;
}

/**
 * Clean up tracked workspaces and temp directories
 */
export async function teardown(): Promise<void> {
  // Clean up temp directories
  if (fs.existsSync(TEMPDIR_TRACKING_DIR)) {
    const files = fs.readdirSync(TEMPDIR_TRACKING_DIR);
    for (const file of files) {
      try {
        const tempDir = fs.readFileSync(path.join(TEMPDIR_TRACKING_DIR, file), "utf-8");
        if (fs.existsSync(tempDir)) {
          fs.rmSync(tempDir, { recursive: true, force: true });
        }
      } catch {
        // ignore
      }
    }
    fs.rmSync(TEMPDIR_TRACKING_DIR, { recursive: true, force: true });
  }

  // Clean up workspaces
  if (!fs.existsSync(TRACKING_DIR)) return;

  const ids = fs.readdirSync(TRACKING_DIR);
  if (ids.length === 0) return;

  fs.rmSync(TRACKING_DIR, { recursive: true, force: true });

  console.log(`[globalTeardown] Cleaning up ${ids.length} workspace(s)...`);
  let client: OperatorClient;
  try {
    client = await initOperatorClient(await loadAccessToken());
  } catch (e) {
    console.warn("[globalTeardown] Skipped workspace cleanup: authentication unavailable", e);
    return;
  }

  for (const id of ids) {
    try {
      await client.deleteWorkspace({ workspaceId: id });
      console.log(`[globalTeardown] Deleted: ${id}`);
    } catch (e) {
      console.warn(`[globalTeardown] Failed: ${id}`, e);
    }
  }
}
