import { timestampDate } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError } from "@connectrpc/connect";
import { z } from "zod";
import { parseOptions, signalOption, uuidOption } from "#/cli/args/parse-options";
import { getErrorDiagnostics, withErrorDiagnostics } from "#/cli/errors/error-diagnostics";
import { CLIError } from "#/cli/errors/errors";
import { type CLIWarning, withCollectedWarnings } from "#/cli/errors/warnings";
import { type CallScope, withCallSignal } from "#/cli/platform/call-signal";
import { type OperatorClient } from "#/cli/platform/client";
import {
  loadUserWorkspaceDefaults,
  readEnvironmentToken,
  type UserWorkspaceDefaults,
} from "#/cli/platform/context";
import { type CliDeps, defaultCliDeps } from "#/cli/platform/deps";
import { loadOperatorClient } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";
import { profileNameSchema } from "#/cli/workspace/profile-name";
import { workspaceNameSchema } from "#/cli/workspace/workspace-name";
import { assertDefined } from "#/utils/assert";
import { omitUndefined } from "#/utils/omit-undefined";
import { parseAge, ttlArg } from "./age";
import { recordedExpiresAt, writeWorkspaceExpiry } from "./expiry";
import { workspaceInfoWithFolderName, type WorkspaceInfo } from "./transform";
import type { Timestamp } from "@bufbuild/protobuf/wkt";

/**
 * Schema for workspace creation options
 * - name: 3-63 chars, lowercase alphanumeric and hyphens, cannot start/end with hyphen
 * - organizationId, folderId: optional UUIDs
 */
// strip unknown keys
const createWorkspaceOptionsSchema = z.object({
  name: workspaceNameSchema,
  region: z.string(),
  deleteProtection: z.boolean().optional(),
  organizationId: uuidOption("organizationId", "organization-id").optional(),
  folderId: uuidOption("folderId", "folder-id").optional(),
  ttl: ttlArg.optional(),
  profile: profileNameSchema.optional(),
  /**
   * Stops the call before it creates the workspace, rejecting with the signal's reason; once that
   * request is sent, the call finishes.
   */
  signal: signalOption(),
});

export type CreateWorkspaceOptions = z.input<typeof createWorkspaceOptionsSchema>;
export type ValidatedCreateWorkspaceOptions = z.output<typeof createWorkspaceOptionsSchema>;

type WorkspaceCreationLocationOptions = Pick<
  CreateWorkspaceOptions,
  "organizationId" | "folderId" | "profile"
>;

/**
 * Resolve the location for a new workspace. Either explicit ID replaces both user defaults.
 * @param options - Location and authentication profile
 * @returns Resolved location and the user defaults used, if any
 */
export async function resolveWorkspaceCreationLocation(options: WorkspaceCreationLocationOptions) {
  const defaults =
    options.organizationId !== undefined || options.folderId !== undefined
      ? undefined
      : await loadUserWorkspaceDefaults({ profile: options.profile });
  return {
    organizationId: defaults ? defaults.organizationId : options.organizationId,
    folderId: defaults ? defaults.folderId : options.folderId,
    defaults,
  };
}

/** A created workspace, plus how recording its prune expiry went when one was requested. */
export type CreatedWorkspaceInfo = WorkspaceInfo & {
  ttl?: TtlWriteResult | undefined;
  /** What the creation warned about, in the order it warned; left out when there is nothing */
  warnings?: CLIWarning[];
};

const validateRegion = async (region: string, client: OperatorClient) => {
  const availableRegions = await client.listAvailableWorkspaceRegions({});
  if (!availableRegions.regions.includes(region)) {
    throw CLIError({
      code: "WORKSPACE_REGION_INVALID",
      message: `Region must be one of: ${availableRegions.regions.join(", ")}.`,
      command: "workspace create",
    });
  }
};

/**
 * Create a new workspace with the given options. Every workspace belongs to an organization.
 * When neither location ID is provided, use the selected user's defaults unless an environment
 * token is set. Throws `WORKSPACE_ORGANIZATION_REQUIRED` before contacting the Platform when no
 * organization is resolved.
 * @param options - Workspace creation options
 * @returns Created workspace info
 */
export async function createWorkspace(
  options: CreateWorkspaceOptions,
): Promise<CreatedWorkspaceInfo> {
  return await createWorkspaceWith(defaultCliDeps, options);
}

/**
 * {@link createWorkspace} with the given Platform access.
 * @param deps - Platform access
 * @param options - Workspace creation options
 * @returns Created workspace info
 */
export async function createWorkspaceWith(
  deps: CliDeps,
  options: CreateWorkspaceOptions,
): Promise<CreatedWorkspaceInfo> {
  return runWorkspaceCreation(deps, options);
}

/** What only the `tailor workspace create` command adds to a creation in the user defaults. */
interface WorkspaceCreationAdapter {
  /** Called with the user defaults the workspace is created in, before it is created. */
  onUserDefaults?: ((defaults: UserWorkspaceDefaults) => void) | undefined;
  /** Called with a failure to create the workspace in the user defaults, before it is thrown. */
  onUserDefaultsFailure?: ((error: unknown, defaults: UserWorkspaceDefaults) => void) | undefined;
}

/**
 * Validate the options, create the workspace, and collect the warnings the creation reports.
 * @param deps - Platform access
 * @param options - Workspace creation options
 * @param adapter - What the command adds when the user defaults are used
 * @returns Created workspace info, with the warnings the creation reported
 */
export async function runWorkspaceCreation(
  deps: CliDeps,
  options: CreateWorkspaceOptions,
  adapter: WorkspaceCreationAdapter = {},
): Promise<CreatedWorkspaceInfo> {
  return withCollectedWarnings(() =>
    withCallSignal(options.signal, async (call) => {
      const { client, validated, defaults } = await prepareWorkspaceCreation(deps, options, call);
      if (defaults) adapter.onUserDefaults?.(defaults);
      try {
        return await createValidatedWorkspaceWithClient(client, validated);
      } catch (error) {
        if (defaults) adapter.onUserDefaultsFailure?.(error, defaults);
        throw error;
      }
    }),
  );
}

type PreparedWorkspaceCreation = {
  client: OperatorClient;
  validated: ValidatedCreateWorkspaceOptions;
  defaults?: UserWorkspaceDefaults | undefined;
};

/**
 * Validate workspace creation options, resolve the organization and folder, and connect to the Platform.
 * @param deps - Platform access
 * @param options - Workspace creation options as the caller gave them
 * @param call - Call the client is bound to
 * @returns The client, the validated options, and the user's workspace defaults
 */
async function prepareWorkspaceCreation(
  deps: CliDeps,
  options: CreateWorkspaceOptions,
  call: CallScope,
): Promise<PreparedWorkspaceCreation> {
  const provided = parseCreateWorkspaceOptions(options);
  const { organizationId, folderId, defaults } = await resolveWorkspaceCreationLocation(provided);
  const validated = validateCreateWorkspaceOptions({ ...provided, organizationId, folderId });
  const client = await loadOperatorClient(deps, {
    profile: validated.profile,
    profilePlatform: true,
    call,
  });
  await validateRegion(validated.region, client);
  return { client, validated, defaults };
}

/**
 * Create a workspace after its local options and region have been validated.
 * @param client - Authenticated Operator client
 * @param options - Validated workspace creation options
 * @returns Created workspace info
 */
export async function createValidatedWorkspaceWithClient(
  client: OperatorClient,
  options: ValidatedCreateWorkspaceOptions,
): Promise<CreatedWorkspaceInfo> {
  // Create workspace
  const resp = await client
    .createWorkspace(
      omitUndefined({
        workspaceName: options.name,
        workspaceRegion: options.region,
        deleteProtection: options.deleteProtection ?? false,
        organizationId: options.organizationId,
        folderId: options.folderId,
      }),
    )
    .catch((error: unknown) => {
      if (
        !options.folderId &&
        error instanceof ConnectError &&
        error.code === Code.PermissionDenied
      ) {
        withErrorDiagnostics(error, {
          suggestion:
            "Without a folder, the workspace is created at the organization's root, which needs the admin or editor role in the organization. With that role in a folder only, pass `folderId` / `--folder-id` together with `organizationId` / `--organization-id`; `tailor workspace get` prints both IDs of an existing workspace. Otherwise, check the active identity with `tailor auth status`, and that a personal access token was created with `--write`.",
        });
      }
      throw error;
    });

  const workspace = assertDefined(resp.workspace, "createWorkspace response missing workspace");
  const ttl =
    options.ttl === undefined
      ? undefined
      : await recordTtl(client, workspace.id, options.ttl, workspace.createTime);

  const info = await workspaceInfoWithFolderName(client, workspace);
  return ttl ? { ...info, ttl } : info;
}

/** Outcome of recording a created workspace's prune expiry. */
export type TtlWriteResult =
  | { state: "written"; expiresAt: Date }
  | { state: "unconfirmed"; expiresAt: Date; requested: string; message: string };

/**
 * Record when a freshly created workspace becomes prunable.
 *
 * The expiry is anchored to the platform's own `createTime` so the creating
 * machine's clock cannot shift it, and stored as an absolute instant so a
 * later change to `createTime` cannot reinterpret it. When the platform
 * reports no `createTime`, the local clock stands in.
 *
 * A failed write is tried once more. That attempt reads the labels first, so
 * it also confirms a first write that landed despite reporting an error.
 *
 * The workspace already exists by the time this runs, so a failure is
 * returned rather than thrown: the caller still has a workspace to report and
 * a profile to create, and its recovery step is `workspace ttl set`, not
 * creating the workspace again.
 * @param client - Authenticated Operator client
 * @param workspaceId - Created workspace ID
 * @param ttl - Duration after creation, such as `24h`
 * @param createTime - Creation time reported by the platform
 * @returns Whether the expiry is known to have been recorded
 */
async function recordTtl(
  client: OperatorClient,
  workspaceId: string,
  ttl: string,
  createTime: Timestamp | undefined,
): Promise<TtlWriteResult> {
  const createdAt = createTime ? timestampDate(createTime) : new Date();
  const expiresAt = recordedExpiresAt(new Date(createdAt.getTime() + parseAge(ttl)));
  const write = () => writeWorkspaceExpiry(client, workspaceId, expiresAt);
  try {
    await write().catch(() => write());
    return { state: "written", expiresAt };
  } catch (error) {
    // The write may still have landed on the platform, so this reports an
    // unconfirmed expiry rather than asserting the workspace records none.
    return {
      state: "unconfirmed",
      expiresAt,
      requested: ttl,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

function parseCreateWorkspaceOptions(
  options: CreateWorkspaceOptions,
): ValidatedCreateWorkspaceOptions {
  const validated = parseOptions(createWorkspaceOptionsSchema, options);
  if (validated.folderId !== undefined && validated.organizationId === undefined) {
    throw CLIError({
      code: "WORKSPACE_FOLDER_WITHOUT_ORGANIZATION",
      message: "A folder ID requires an organization ID.",
      suggestion: "Give the organization that owns the folder as well.",
    });
  }
  return validated;
}

/**
 * Validate workspace creation options without making API calls. Call it once the
 * user defaults have been applied, since every workspace needs an organization.
 * @param options - Workspace creation options
 * @returns Validated workspace creation options
 */
export function validateCreateWorkspaceOptions(
  options: CreateWorkspaceOptions,
): ValidatedCreateWorkspaceOptions {
  const validated = parseCreateWorkspaceOptions(options);
  if (validated.organizationId === undefined) {
    throw CLIError({
      code: "WORKSPACE_ORGANIZATION_REQUIRED",
      message: "A workspace must be created in an organization.",
      // User defaults are not read while an environment token is set, so only point at them otherwise.
      suggestion: readEnvironmentToken()
        ? "Pass `organizationId` / `--organization-id` (the CLI also reads TAILOR_PLATFORM_ORGANIZATION_ID)."
        : "Pass `organizationId` / `--organization-id` (the CLI also reads TAILOR_PLATFORM_ORGANIZATION_ID), or set a default organization with `tailor user update --default-organization-id`.",
    });
  }
  return validated;
}

function describeUserDefaults(defaults: UserWorkspaceDefaults): string {
  return defaults.folderId
    ? `folder ${defaults.folderId} in organization ${defaults.organizationId}`
    : `organization ${defaults.organizationId}`;
}

/**
 * Log that a new workspace is about to be created in the user's default location.
 * @param defaults - User defaults applied to this run
 */
export function announceUserDefaults(defaults: UserWorkspaceDefaults): void {
  logger.info(
    `Creating the workspace in ${describeUserDefaults(defaults)}, the default set by \`tailor user update\`.`,
  );
}

/**
 * Name the user defaults a run targeted, for suggestions on failures they shaped.
 * @param defaults - User defaults applied to this run
 * @returns Sentence naming the default location
 */
export function userDefaultsTarget(defaults: UserWorkspaceDefaults): string {
  return `This run targeted ${describeUserDefaults(defaults)}, the default set by \`tailor user update\`.`;
}

/**
 * Error context fields for the user defaults a run targeted.
 * @param defaults - User defaults applied to this run
 * @returns Default organization and folder IDs
 */
export function userDefaultsContext(defaults: UserWorkspaceDefaults) {
  return {
    defaultOrganizationId: defaults.organizationId,
    defaultFolderId: defaults.folderId ?? null,
  };
}

/**
 * Point a NotFound or PermissionDenied creation failure at the user defaults it targeted.
 * @param error - Workspace creation failure
 * @param defaults - User defaults applied to this run
 */
export function pointAtUserDefaults(error: unknown, defaults: UserWorkspaceDefaults): void {
  if (
    error instanceof ConnectError &&
    (error.code === Code.NotFound || error.code === Code.PermissionDenied)
  ) {
    withErrorDiagnostics(error, {
      suggestion: `${userDefaultsTarget(defaults)} Check that it exists and that this user can create workspaces there, or pass \`organizationId\` / \`--organization-id\` (and \`folderId\` / \`--folder-id\`) to choose another location.`,
      context: {
        ...getErrorDiagnostics(error).context,
        ...userDefaultsContext(defaults),
      },
    });
  }
}

export { validateWorkspaceName } from "#/cli/workspace/workspace-name";
