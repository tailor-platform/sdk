import { Code, ConnectError } from "@connectrpc/connect";
import {
  CLIError,
  type CLIErrorNextAction,
  formatCommandHint,
  internalError,
} from "#/cli/errors/errors";
import { reportWarning } from "#/cli/errors/warnings";
import { getPlatformBaseUrl, type OperatorClient } from "#/cli/platform/client";
import {
  loadAccessToken,
  loadPlatformClientConfig,
  tryLoadWorkspaceId,
  type UserWorkspaceDefaults,
} from "#/cli/platform/context";
import { type CliDeps } from "#/cli/platform/deps";
import {
  createValidatedWorkspaceWithClient,
  pointAtUserDefaults,
  resolveWorkspaceCreationLocation,
  userDefaultsContext,
  userDefaultsTarget,
  type ValidatedCreateWorkspaceOptions,
  validateCreateWorkspaceOptions,
  validateWorkspaceName,
} from "../workspace/create";
import { listWorkspacesWithClient } from "../workspace/list";
import { workspaceInfo, type WorkspaceInfo } from "../workspace/transform";
import { reportDeployProgress } from "./progress";
import { deployCall, deploySignal } from "./signal";
import {
  loadWorkspaceContext,
  saveWorkspaceContext,
  type WorkspaceContext,
} from "./workspace-context";
import type { DeployWorkspaceSelection, DeployWorkspaceSummary } from "./progress-events";

export interface ResolveDeployWorkspaceOptions {
  workspaceId?: string | undefined;
  profile?: string | undefined;
  createWorkspace?: boolean | undefined;
  workspaceName?: string | undefined;
  workspaceRegion?: string | undefined;
  organizationId?: string | undefined;
  folderId?: string | undefined;
  dryRun?: boolean | undefined;
  keepSavedSelection?: boolean | undefined;
  contextTargets?: readonly WorkspaceContextTarget[] | undefined;
  /** The `tailor deploy` command line of this run; without it, errors suggest no rerun. */
  deployArgs?: readonly string[] | undefined;
  workspaceCommandArgs?: readonly string[] | undefined;
  workspaceCommandJson?: boolean | undefined;
  /** Questions to ask where a run without them stops with an error naming the option. */
  prompts?: DeployWorkspacePrompts | undefined;
}

/** An organization the user can create a workspace in. */
export interface WorkspaceOrganizationChoice {
  organizationId: string;
  organizationName: string;
}

/** The workspace a deploy is about to create. */
export interface WorkspaceCreationRequest {
  name: string;
  region: string;
  organizationId?: string | undefined;
  folderId?: string | undefined;
}

/** The questions `tailor deploy` asks while it resolves its workspace. */
export interface DeployWorkspacePrompts {
  /** Returns the id of the chosen workspace, or undefined to create one. */
  selectWorkspace: (workspaces: readonly WorkspaceInfo[]) => Promise<string | undefined>;
  selectOrganization: (organizations: readonly WorkspaceOrganizationChoice[]) => Promise<string>;
  workspaceName: () => Promise<string>;
  workspaceRegion: (regions: readonly string[]) => Promise<string>;
  confirmCreation: (request: WorkspaceCreationRequest) => Promise<boolean>;
}

interface WorkspaceContextTarget {
  configPath: string;
  /** Id of the application a `defineConfig()` config deploys; a workspace config has none. */
  applicationId?: string;
}

type DeployWorkspaceOptions = ResolveDeployWorkspaceOptions & {
  userDefaults?: UserWorkspaceDefaults | undefined;
  /** Set once the user defaults have been applied to the organization and folder. */
  locationResolved?: boolean | undefined;
};

export interface ResolvedDeployWorkspace {
  client: OperatorClient;
  workspaceId: string;
  /** Set when the deploy created the workspace. */
  created?: true | undefined;
}

function executableAction(args: readonly string[]): CLIErrorNextAction {
  return { command: "tailor", args };
}

function deployRerun(
  options: ResolveDeployWorkspaceOptions,
  args: readonly string[],
): { next?: CLIErrorNextAction } {
  return options.deployArgs ? { next: executableAction([...options.deployArgs, ...args]) } : {};
}

function workspaceCommandArgs(options: ResolveDeployWorkspaceOptions): readonly string[] {
  return options.workspaceCommandArgs ?? [];
}

// Every workspace needs an organization, so once the user defaults have been applied a
// suggested creation command names one, as a placeholder when none was resolved.
function organizationArgs(options: DeployWorkspaceOptions): readonly string[] {
  if (options.organizationId !== undefined) return ["--organization-id", options.organizationId];
  return options.locationResolved ? ["--organization-id", "<organization-id>"] : [];
}

function createDeployArgs(
  options: DeployWorkspaceOptions,
  name: string,
  region: string,
): readonly string[] {
  return [
    "--create-workspace",
    "--workspace-name",
    name,
    "--workspace-region",
    region,
    ...organizationArgs(options),
    ...(options.folderId ? ["--folder-id", options.folderId] : []),
  ];
}

function selectDeployRerun(options: ResolveDeployWorkspaceOptions) {
  // oxlint-disable-next-line local/no-hand-built-context-args -- deployArgs already carries the run's env files and profile
  return deployRerun(options, ["--workspace-id", "<workspace-id>"]);
}

function userDefaultsDiagnostics(options: DeployWorkspaceOptions, suggestion: string) {
  const defaults = options.userDefaults;
  return defaults
    ? {
        suggestion: `${suggestion} ${userDefaultsTarget(defaults)}`,
        context: userDefaultsContext(defaults),
      }
    : { suggestion, context: {} };
}

function workspaceSummary(workspace: WorkspaceInfo): DeployWorkspaceSummary {
  const { id, name, region, organizationId, folderId, folderName } = workspace;
  return { id, name, region, organizationId, folderId, folderName };
}

function reportWorkspace(workspace: WorkspaceInfo, selection: DeployWorkspaceSelection): void {
  reportDeployProgress({
    type: "workspaceResolved",
    workspace: workspaceSummary(workspace),
    selection,
  });
}

function workspaceMatchesRequestedIdentity(
  workspace: WorkspaceInfo,
  options: ResolveDeployWorkspaceOptions,
): boolean {
  return (
    options.workspaceName === workspace.name &&
    options.workspaceRegion === workspace.region &&
    options.organizationId === workspace.organizationId &&
    options.folderId === workspace.folderId
  );
}

function workspaceIdentity(workspace: WorkspaceInfo) {
  const { id, name, region, organizationId, folderId } = workspace;
  return { id, name, region, organizationId, folderId };
}

function projectContextTargets(
  contextTargets?: readonly WorkspaceContextTarget[],
): WorkspaceContextTarget[] | undefined {
  if (!contextTargets) return undefined;
  return [...new Map(contextTargets.map((target) => [target.configPath, target])).values()];
}

async function loadProjectContexts(
  platformUrl: string,
  contextTargets?: readonly WorkspaceContextTarget[],
): Promise<WorkspaceContext[]> {
  const targets = projectContextTargets(contextTargets);
  if (!targets || targets.length === 0) {
    const context = await loadWorkspaceContext(platformUrl);
    return context ? [context] : [];
  }
  const contexts = await Promise.all(
    targets.map(({ configPath, applicationId }) =>
      loadWorkspaceContext(platformUrl, configPath, applicationId),
    ),
  );
  return contexts.filter((context): context is WorkspaceContext => context !== undefined);
}

async function persistWorkspaceContext(
  context: WorkspaceContext,
  contextTargets?: readonly WorkspaceContextTarget[],
): Promise<void> {
  const targets = projectContextTargets(contextTargets);
  if (!targets || targets.length === 0) {
    await saveWorkspaceContext(context);
    return;
  }
  const results = await Promise.allSettled(
    targets.map(({ configPath, applicationId }) =>
      saveWorkspaceContext(context, configPath, applicationId),
    ),
  );
  const failures = results.filter((result) => result.status === "rejected");
  if (failures.length > 0) {
    throw CLIError({
      code: "WORKSPACE_CONTEXT_SAVE_FAILED",
      message: failures
        .map(({ reason }) => (reason instanceof Error ? reason.message : String(reason)))
        .join("; "),
    });
  }
}

async function rememberWorkspaceContext(
  context: WorkspaceContext,
  options: ResolveDeployWorkspaceOptions,
  failurePolicy: "error-on-partial" | "warn" = "error-on-partial",
): Promise<void> {
  if (options.dryRun || options.keepSavedSelection) return;
  try {
    await persistWorkspaceContext(context, options.contextTargets);
  } catch (error) {
    const contextPathCount = projectContextTargets(options.contextTargets)?.length;
    if ((contextPathCount ?? 0) > 1 && failurePolicy === "error-on-partial") {
      throw CLIError({
        code: "WORKSPACE_CONTEXT_SAVE_FAILED",
        message: "The workspace selection could not be saved for every configuration file.",
        details: error instanceof Error ? error.message : String(error),
        suggestion: "Fix project state permissions, then rerun deploy with the workspace ID.",
        // oxlint-disable-next-line local/no-hand-built-context-args -- deployArgs already carries the run's env files and profile
        ...deployRerun(options, [`--workspace-id=${context.workspaceId}`]),
        context: {
          workspaceId: context.workspaceId,
          configPaths: options.contextTargets?.map(({ configPath }) => configPath),
        },
      });
    }
    const reason = error instanceof Error ? error.message : String(error);
    reportWarning({
      type: "workspaceSelectionNotSaved",
      message: `Could not save the project workspace selection (${reason}). Pass ${context.workspaceId} as \`workspaceId\` / \`--workspace-id\` on later runs.`,
      context: {
        workspaceId: context.workspaceId,
        configPaths: options.contextTargets?.map(({ configPath }) => configPath),
        error: reason,
      },
    });
  }
}

async function useWorkspace(
  client: OperatorClient,
  platformUrl: string,
  workspace: WorkspaceInfo,
  options: ResolveDeployWorkspaceOptions,
  selection: DeployWorkspaceSelection,
  failurePolicy: "error-on-partial" | "warn" = "error-on-partial",
): Promise<ResolvedDeployWorkspace> {
  await rememberWorkspaceContext(
    {
      version: 1,
      platformUrl,
      workspaceId: workspace.id,
    },
    options,
    failurePolicy,
  );
  reportWorkspace(workspace, selection);
  return { client, workspaceId: workspace.id };
}

function useRememberedWorkspace(
  client: OperatorClient,
  workspace: WorkspaceInfo,
): ResolvedDeployWorkspace {
  reportWorkspace(workspace, "saved");
  return { client, workspaceId: workspace.id };
}

async function chooseWorkspace(
  client: OperatorClient,
  platformUrl: string,
  workspaces: readonly WorkspaceInfo[],
  options: DeployWorkspaceOptions,
  prompts: DeployWorkspacePrompts,
): Promise<ResolvedDeployWorkspace> {
  const workspaceId = await prompts.selectWorkspace(workspaces);
  if (workspaceId === undefined) {
    return createWorkspaceForDeploy(client, platformUrl, options);
  }
  const workspace = workspaces.find(({ id }) => id === workspaceId);
  if (!workspace) throw internalError("Selected workspace was not found");
  return useWorkspace(client, platformUrl, workspace, options, "selected");
}

function invalidCreateOptionsError(
  options: DeployWorkspaceOptions,
  name: string,
  region: string,
  details: string,
): Error {
  return CLIError({
    code: "WORKSPACE_CREATE_OPTIONS_INVALID",
    message: "Workspace creation options are invalid.",
    details,
    suggestion: "Correct the workspace creation options and rerun deploy.",
    ...deployRerun(options, createDeployArgs(options, name, region)),
  });
}

/**
 * Ask which organization a new workspace belongs to.
 * @param client - Authenticated Operator client
 * @param prompts - The questions the run can ask
 * @returns Selected organization ID
 */
async function promptOrganization(
  client: OperatorClient,
  prompts: DeployWorkspacePrompts,
): Promise<string> {
  const { userOrganizations } = await client.listUserOrganizations({});
  if (userOrganizations.length === 0) {
    throw CLIError({
      code: "WORKSPACE_ORGANIZATION_REQUIRED",
      message: "A workspace must be created in an organization, and this user belongs to none.",
      suggestion: "Ask an organization admin to add this user, then rerun deploy.",
    });
  }
  return prompts.selectOrganization(
    userOrganizations.map(({ organizationId, organizationName }) => ({
      organizationId,
      organizationName,
    })),
  );
}

/**
 * Resolve the organization a new workspace belongs to: the given one, or the one the user
 * picks in a run that can ask and can create a workspace. Otherwise it stays unresolved,
 * and validation rejects the creation with WORKSPACE_CREATE_OPTIONS_INVALID.
 * @param client - Authenticated Operator client
 * @param options - Deploy workspace options
 * @returns Options with the organization resolved where possible
 */
async function resolveCreationOrganization(
  client: OperatorClient,
  options: DeployWorkspaceOptions,
): Promise<DeployWorkspaceOptions> {
  const { prompts } = options;
  if (options.organizationId !== undefined || !prompts || options.dryRun) return options;
  return { ...options, organizationId: await promptOrganization(client, prompts) };
}

const WORKSPACE_CREATE_OPTIONS = [
  ["workspaceName", "--workspace-name"],
  ["workspaceRegion", "--workspace-region"],
] as const;

function formatCreateOptions(
  options: ReadonlyArray<(typeof WORKSPACE_CREATE_OPTIONS)[number]>,
): string {
  return options.map(([option, flag]) => `\`${option}\` / \`${flag}\``).join(" and ");
}

async function createWorkspace(
  client: OperatorClient,
  platformUrl: string,
  requestedOptions: DeployWorkspaceOptions,
  availableRegions: readonly string[],
  validatedOptions?: ValidatedCreateWorkspaceOptions,
): Promise<ResolvedDeployWorkspace> {
  const options = await resolveCreationOrganization(client, requestedOptions);
  const { prompts } = options;
  let name = options.workspaceName;
  let region = options.workspaceRegion;

  if (prompts) {
    name ??= await prompts.workspaceName();
    region ??= await prompts.workspaceRegion(availableRegions);
  } else {
    const missing = WORKSPACE_CREATE_OPTIONS.filter(
      ([option]) => (option === "workspaceName" ? name : region) === undefined,
    );
    if (missing.length > 0) {
      throw CLIError({
        code: "WORKSPACE_CREATE_OPTIONS_REQUIRED",
        message: `Creating a workspace without prompting needs ${formatCreateOptions(WORKSPACE_CREATE_OPTIONS)}.`,
        suggestion: `Pass ${formatCreateOptions(missing)}.`,
        ...deployRerun(options, createDeployArgs(options, name ?? "<name>", region ?? "<region>")),
        context: { missingOptions: missing.map(([option]) => option) },
      });
    }
  }

  if (!name || !region) throw internalError("Workspace creation options were not resolved");

  let validated = validatedOptions;
  if (!validated) {
    try {
      validated = validateCreateWorkspaceOptions({
        name,
        region,
        organizationId: options.organizationId,
        folderId: options.folderId,
      });
    } catch (error) {
      throw invalidCreateOptionsError(
        options,
        name,
        region,
        error instanceof Error ? error.message : String(error),
      );
    }
    if (!availableRegions.includes(region)) {
      throw invalidCreateOptionsError(
        options,
        name,
        region,
        `Region must be one of: ${availableRegions.join(", ")}.`,
      );
    }
  }

  if (options.userDefaults) {
    reportDeployProgress({ type: "workspaceDefaultsApplied", ...options.userDefaults });
  }
  if (prompts) {
    const confirmed = await prompts.confirmCreation({
      name,
      region,
      organizationId: options.organizationId,
      folderId: options.folderId,
    });
    if (!confirmed) {
      throw CLIError({
        code: "WORKSPACE_CREATION_CANCELLED",
        message: "Workspace creation was cancelled.",
      });
    }
  }

  let workspace: WorkspaceInfo;
  try {
    workspace = await createValidatedWorkspaceWithClient(client, validated);
  } catch (error) {
    if (
      error instanceof ConnectError &&
      ![
        Code.Canceled,
        Code.Unknown,
        Code.DeadlineExceeded,
        Code.Aborted,
        Code.Internal,
        Code.Unavailable,
        Code.DataLoss,
      ].includes(error.code)
    ) {
      if (options.userDefaults) pointAtUserDefaults(error, options.userDefaults);
      throw error;
    }
    throw CLIError({
      code: "WORKSPACE_CREATION_FAILED",
      message: "Workspace creation did not complete successfully.",
      details: error instanceof Error ? error.message : String(error),
      suggestion:
        "The outcome may be uncertain. List workspaces before retrying creation to avoid duplicates.",
      next: executableAction(["workspace", "list", ...workspaceCommandArgs(options), "--json"]),
    });
  }

  await rememberWorkspaceContext(
    {
      version: 1,
      platformUrl,
      workspaceId: workspace.id,
    },
    options,
  );
  reportWorkspace(workspace, "created");
  return { client, workspaceId: workspace.id, created: true };
}

async function createWorkspaceForDeploy(
  client: OperatorClient,
  platformUrl: string,
  options: DeployWorkspaceOptions,
  requestedRegions?: readonly string[],
  validatedOptions?: ValidatedCreateWorkspaceOptions,
): Promise<ResolvedDeployWorkspace> {
  const regions = requestedRegions ?? (await client.listAvailableWorkspaceRegions({})).regions;
  if (options.dryRun) {
    throw CLIError({
      code: "WORKSPACE_CREATION_DISABLED_IN_DRY_RUN",
      message: "Dry-run cannot create the workspace required to build a deployment plan.",
      suggestion:
        "Create a workspace explicitly, then rerun the same dry-run with its workspace ID.",
      context: { availableRegions: regions },
    });
  }
  return createWorkspace(client, platformUrl, options, regions, validatedOptions);
}

/**
 * Resolve or provision the workspace used by deploy.
 * Explicit configuration wins over project context and account discovery.
 * @param deps - Platform access
 * @param input - Deploy workspace selection and creation options
 * @returns Authenticated client and resolved workspace ID
 */
export async function resolveDeployWorkspace(
  deps: CliDeps,
  input: ResolveDeployWorkspaceOptions = {},
): Promise<ResolvedDeployWorkspace> {
  let options: DeployWorkspaceOptions = input;
  const createOptions = WORKSPACE_CREATE_OPTIONS.filter(
    ([option]) => options[option] !== undefined,
  );
  if (!options.createWorkspace && createOptions.length > 0) {
    throw CLIError({
      code: "WORKSPACE_CREATE_FLAG_REQUIRED",
      message: `\`createWorkspace\` / \`--create-workspace\` is required with ${formatCreateOptions(createOptions)}.`,
      suggestion:
        "Add `createWorkspace` / `--create-workspace` or remove the workspace creation options.",
      ...deployRerun(
        options,
        createDeployArgs(
          options,
          options.workspaceName ?? "<name>",
          options.workspaceRegion ?? "<region>",
        ),
      ),
      context: { options: createOptions.map(([option]) => option) },
    });
  }
  if (options.createWorkspace && options.workspaceName !== undefined) {
    const nameValidation = validateWorkspaceName(options.workspaceName);
    if (nameValidation !== true) {
      throw invalidCreateOptionsError(
        options,
        options.workspaceName,
        options.workspaceRegion ?? "<region>",
        nameValidation,
      );
    }
  }
  if (options.createWorkspace && options.workspaceRegion === "") {
    throw invalidCreateOptionsError(
      options,
      options.workspaceName ?? "<name>",
      options.workspaceRegion,
      "Region must not be empty.",
    );
  }

  const explicitWorkspaceId = await tryLoadWorkspaceId({
    workspaceId: options.workspaceId,
    profile: options.profile,
  });
  const accessToken = await loadAccessToken({ profile: options.profile, signal: deploySignal() });
  const platformConfig = await loadPlatformClientConfig({
    profile: options.profile,
    allowMissingProfile: explicitWorkspaceId !== undefined,
  });
  const platformUrl = getPlatformBaseUrl(platformConfig);
  const created = await deps.initOperatorClient(accessToken, platformConfig, {
    createsPlannedResources: true,
  });
  const client = deployCall()?.bind(created) ?? created;

  if (explicitWorkspaceId) {
    const workspaceNotFoundError = () => {
      const listArgs = ["workspace", "list", ...workspaceCommandArgs(options)];
      return CLIError({
        code: "WORKSPACE_NOT_FOUND",
        message: `Workspace "${explicitWorkspaceId}" was not found.`,
        suggestion: `Check the workspace ID; run ${formatCommandHint({ command: "tailor", args: listArgs })} to see the workspaces you can access.`,
        next: executableAction([...listArgs, "--json"]),
      });
    };
    let response;
    try {
      response = await client.getWorkspace({ workspaceId: explicitWorkspaceId });
    } catch (error) {
      if (error instanceof ConnectError && error.code === Code.NotFound)
        throw workspaceNotFoundError();
      throw error;
    }
    if (!response.workspace) throw workspaceNotFoundError();
    return useWorkspace(
      client,
      platformUrl,
      workspaceInfo(response.workspace),
      options,
      "given",
      "warn",
    );
  }

  const location = await resolveWorkspaceCreationLocation(options);
  options = {
    ...options,
    organizationId: location.organizationId,
    folderId: location.folderId,
    userDefaults: location.defaults,
    locationResolved: true,
  };

  const { prompts } = options;
  const interactive = prompts !== undefined;
  // An explicit creation request needs its organization before the reuse checks below
  // compare existing workspaces against it.
  if (options.createWorkspace) {
    options = await resolveCreationOrganization(client, options);
  }

  let requestedCreateOptions;
  if (
    options.createWorkspace &&
    options.workspaceName !== undefined &&
    options.workspaceRegion !== undefined
  ) {
    try {
      requestedCreateOptions = validateCreateWorkspaceOptions({
        name: options.workspaceName,
        region: options.workspaceRegion,
        organizationId: options.organizationId,
        folderId: options.folderId,
      });
    } catch (error) {
      throw invalidCreateOptionsError(
        options,
        options.workspaceName,
        options.workspaceRegion,
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  const [contexts, workspaces] = await Promise.all([
    loadProjectContexts(platformUrl, options.contextTargets),
    listWorkspacesWithClient(client),
  ]);

  const contextWorkspaceIds = new Set(contexts.map(({ workspaceId }) => workspaceId));
  const linkedWorkspace =
    contextWorkspaceIds.size === 1
      ? workspaces.find(({ id }) => contextWorkspaceIds.has(id))
      : undefined;
  if (
    linkedWorkspace &&
    (!options.createWorkspace || workspaceMatchesRequestedIdentity(linkedWorkspace, options))
  ) {
    const contextTargetCount = projectContextTargets(options.contextTargets)?.length ?? 1;
    return contexts.length === contextTargetCount
      ? useRememberedWorkspace(client, linkedWorkspace)
      : useWorkspace(client, platformUrl, linkedWorkspace, options, "linked");
  }

  const onlyWorkspace = workspaces.length === 1 ? workspaces[0] : undefined;
  const canReuseOnlyWorkspace =
    onlyWorkspace !== undefined &&
    requestedCreateOptions !== undefined &&
    workspaceMatchesRequestedIdentity(onlyWorkspace, options);
  let requestedRegions: { regions: readonly string[] } | undefined;
  if (requestedCreateOptions && !canReuseOnlyWorkspace) {
    requestedRegions = await client.listAvailableWorkspaceRegions({});
    if (!requestedRegions.regions.includes(requestedCreateOptions.region)) {
      throw invalidCreateOptionsError(
        options,
        requestedCreateOptions.name,
        requestedCreateOptions.region,
        `Region must be one of: ${requestedRegions.regions.join(", ")}.`,
      );
    }
  }

  if (
    workspaces.length === 0 &&
    (interactive || options.createWorkspace || contexts.length === 0)
  ) {
    const regions =
      requestedRegions?.regions ?? (await client.listAvailableWorkspaceRegions({})).regions;
    if (options.dryRun || interactive || options.createWorkspace) {
      return createWorkspaceForDeploy(
        client,
        platformUrl,
        options,
        regions,
        requestedCreateOptions,
      );
    }

    const diagnostics = userDefaultsDiagnostics(
      options,
      "Create one during deploy by passing `createWorkspace` / `--create-workspace` with `workspaceName` / `--workspace-name` and one of the available regions as `workspaceRegion` / `--workspace-region`.",
    );
    throw CLIError({
      code: "WORKSPACE_NOT_FOUND",
      message: "No workspaces are available for this account.",
      suggestion: diagnostics.suggestion,
      ...deployRerun(options, createDeployArgs(options, "<name>", "<region>")),
      context: { availableRegions: regions, ...diagnostics.context },
    });
  }

  if (contextWorkspaceIds.size > 1) {
    const canReplaceStaleContexts =
      options.createWorkspace === true &&
      options.workspaceName !== undefined &&
      options.workspaceRegion !== undefined &&
      workspaces.length === 0;
    if (!interactive && !canReplaceStaleContexts) {
      throw CLIError({
        code: "WORKSPACE_CONTEXT_CONFLICT",
        message: "The deployed configuration files are linked to different workspaces.",
        suggestion:
          "Choose one workspace for the combined deployment with `workspaceId` / `--workspace-id`.",
        ...selectDeployRerun(options),
        context: { savedWorkspaceIds: [...contextWorkspaceIds] },
      });
    }
    if (prompts && workspaces.length > 0 && !options.createWorkspace) {
      return chooseWorkspace(client, platformUrl, workspaces, options, prompts);
    }
  }

  if (!linkedWorkspace && contexts.length > 0) {
    const explicitlyEnsuringSingleTarget =
      options.createWorkspace === true &&
      options.workspaceName !== undefined &&
      options.workspaceRegion !== undefined &&
      workspaces.length <= 1;
    if (!interactive && !explicitlyEnsuringSingleTarget) {
      throw CLIError({
        code: "WORKSPACE_CONTEXT_STALE",
        message: "The saved project workspace is no longer available.",
        suggestion: "Choose an available workspace with `workspaceId` / `--workspace-id`.",
        ...selectDeployRerun(options),
        context: {
          savedWorkspaceIds: [...contextWorkspaceIds],
          workspaces: workspaces.map(workspaceIdentity),
        },
      });
    }
    if (prompts && workspaces.length > 0 && !options.createWorkspace) {
      return chooseWorkspace(client, platformUrl, workspaces, options, prompts);
    }
  }

  if (workspaces.length === 1) {
    const [workspace] = workspaces;
    if (!workspace) throw internalError("Workspace discovery returned an invalid result");

    if (options.createWorkspace && !workspaceMatchesRequestedIdentity(workspace, options)) {
      const diagnostics = userDefaultsDiagnostics(
        options,
        "Use the existing workspace, or run the explicit workspace create command to create another one.",
      );
      throw CLIError({
        code: "WORKSPACE_CREATE_CONFLICT",
        message: "The existing workspace does not match the requested workspace.",
        suggestion: diagnostics.suggestion,
        next: executableAction([
          "workspace",
          "create",
          ...workspaceCommandArgs(options),
          ...(options.workspaceCommandJson ? ["--json"] : []),
          "--name",
          options.workspaceName ?? "<name>",
          "--region",
          options.workspaceRegion ?? "<region>",
          ...organizationArgs(options),
          ...(options.folderId ? ["--folder-id", options.folderId] : []),
        ]),
        context: {
          existingWorkspace: workspaceIdentity(workspace),
          ...diagnostics.context,
        },
      });
    }

    if (options.createWorkspace) {
      return useWorkspace(client, platformUrl, workspace, options, "matched");
    }
  }

  if (workspaces.length > 0) {
    if (!prompts) {
      throw CLIError({
        code: "WORKSPACE_SELECTION_REQUIRED",
        message: "Non-interactive deployment requires an explicit workspace.",
        suggestion: "Pass `workspaceId` / `--workspace-id` or set TAILOR_PLATFORM_WORKSPACE_ID.",
        ...selectDeployRerun(options),
        context: {
          workspaces: workspaces.map(workspaceIdentity),
        },
      });
    }

    return chooseWorkspace(client, platformUrl, workspaces, options, prompts);
  }

  throw internalError("Workspace discovery returned an invalid result");
}
