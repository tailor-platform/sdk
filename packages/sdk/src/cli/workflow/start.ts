import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { AuthInvokerSchema } from "@tailor-platform/tailor-proto/auth_resource_pb";
import { type MachineUserInputSource } from "#/cli/args/args";
import { machineUserAuths } from "#/cli/config/config-file";
import { loadConfigFile } from "#/cli/config/config-loader";
import { CLIError } from "#/cli/errors/errors";
import { withCallSignal } from "#/cli/platform/call-signal";
import { type initOperatorClient } from "#/cli/platform/client";
import { loadMachineUserName } from "#/cli/platform/context";
import { type CliDeps, defaultCliDeps } from "#/cli/platform/deps";
import { resolveMachineUser } from "#/cli/platform/machine-user";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { omitUndefined } from "#/utils/omit-undefined";
import { resolveWorkflow } from "./get";
import { type WorkflowWaitUntil } from "./status";
import { renderWorkflowWaitOnRequest } from "./wait-output";
import {
  waitForWorkflowExecution,
  type WorkflowWaitProgressEvent,
  type WorkflowWaitResult,
} from "./waiter";
// Import from the public entry (not `#/configure/services/auth/types`) so the `./cli` d.ts references
// `@tailor-platform/sdk` externally instead of inlining the registry — a single
// generated `declare module "@tailor-platform/sdk"` then narrows both entries.
// eslint-disable-next-line local/import-boundaries -- the public entry, for the reason above
import type { MachineUserInvoker } from "@tailor-platform/sdk";
import type { Jsonifiable } from "type-fest";

type WorkflowLike = {
  name: string;
  mainJob: {
    body: unknown;
  };
};

type WorkflowInvoker<M extends string = string> = {
  namespace: string;
  machineUserName: M;
};

type WorkflowInput<W extends WorkflowLike> = W extends WorkflowLike
  ? W["mainJob"]["body"] extends (...args: infer Args) => unknown
    ? Args[0]
    : never
  : never;

type StartWorkflowArgOptionForSingleWorkflow<W extends WorkflowLike> = WorkflowLike extends W
  ? { arg?: Jsonifiable | undefined }
  : undefined extends WorkflowInput<W>
    ? { arg?: WorkflowInput<W> | undefined }
    : { arg: WorkflowInput<W> };

type StartWorkflowArgOption<W extends WorkflowLike> = W extends WorkflowLike
  ? StartWorkflowArgOptionForSingleWorkflow<W>
  : never;

type StartWorkflowByNameOptions = {
  name: string;
  machineUser?: string | undefined;
  arg?: Jsonifiable | undefined;
  workspaceId?: string | undefined;
  profile?: string | undefined;
  configPath?: string | undefined;
  interval?: number | undefined;
  machineUserSource?: MachineUserInputSource | undefined;
};

type StartWorkflowTypedBaseOptions<W extends WorkflowLike> = {
  workflow: W;
  /** Machine user to start the workflow as, by name or with its Auth service. */
  invoker: MachineUserInvoker;
  workspaceId?: string | undefined;
  profile?: string | undefined;
  configPath?: string | undefined;
  interval?: number | undefined;
  /**
   * Stops the call before it starts the workflow, rejecting with the signal's reason; once the
   * start is sent, the call finishes. The returned `wait()` takes its own.
   */
  signal?: AbortSignal | undefined;
};

export type StartWorkflowTypedOptions<W extends WorkflowLike = WorkflowLike> =
  W extends WorkflowLike ? StartWorkflowTypedBaseOptions<W> & StartWorkflowArgOption<W> : never;

export { waitForWorkflowExecution as waitForExecution };

export interface WaitOptions {
  /**
   * @deprecated since NEXT_RELEASE — pass `onProgress` and print the events instead; until v3 removes it, `true` still prints the progress to stderr. codemod: v3/cli-wait-show-progress
   */
  showProgress?: boolean | undefined;
  timeout?: number | undefined;
  until?: WorkflowWaitUntil | undefined;
  /** Stops waiting when it aborts; the call then rejects with its reason. The execution keeps running. */
  signal?: AbortSignal | undefined;
  /** Called with each change the wait observes; see {@link WorkflowWaitProgressEvent}. An error it throws, or a rejection of a promise it returns, is logged as a warning, once per call, and does not end the wait; the promise is not awaited. */
  onProgress?: ((event: WorkflowWaitProgressEvent) => void) | undefined;
}

export interface StartWorkflowResultWithWait {
  executionId: string;
  wait: (options?: WaitOptions) => Promise<WorkflowWaitResult>;
}

interface StartWorkflowCoreOptions {
  client: Awaited<ReturnType<typeof initOperatorClient>>;
  workspaceId: string;
  workflowName: string;
  invoker: WorkflowInvoker<string>;
  arg?: unknown;
  interval?: number | undefined;
}

async function startWorkflowCore(
  options: StartWorkflowCoreOptions,
): Promise<StartWorkflowResultWithWait> {
  const { client, workspaceId, workflowName } = options;

  try {
    const workflow = await resolveWorkflow(client, workspaceId, workflowName);
    const invoker = create(AuthInvokerSchema, options.invoker);
    const arg =
      options.arg === undefined
        ? undefined
        : typeof options.arg === "string"
          ? options.arg
          : JSON.stringify(options.arg);

    const { executionId } = await client.startWorkflow(
      omitUndefined({
        workspaceId,
        workflowId: workflow.id,
        authInvoker: invoker,
        arg,
      }),
    );

    return {
      executionId,
      wait: (waitOptions?: WaitOptions) =>
        renderWorkflowWaitOnRequest(waitOptions ?? {}, (onProgress) =>
          waitForWorkflowExecution({
            client,
            workspaceId,
            executionId,
            interval: options.interval ?? 3000,
            timeout: waitOptions?.timeout,
            until: waitOptions?.until,
            trackJobs: true,
            signal: waitOptions?.signal,
            onProgress,
          }),
        ),
    };
  } catch (error) {
    if (error instanceof ConnectError && error.code === Code.NotFound) {
      throw CLIError({
        code: "WORKFLOW_NOT_FOUND",
        message: `Workflow '${workflowName}' not found.`,
        cause: error,
      });
    }
    throw error;
  }
}

type ResolveStartInvokerOptions = {
  client: Awaited<ReturnType<typeof initOperatorClient>>;
  workspaceId: string;
  configPath?: string | undefined;
  invoker: MachineUserInvoker | string;
};

async function resolveStartInvoker(
  options: ResolveStartInvokerOptions,
): Promise<WorkflowInvoker<string>> {
  const { invoker } = options;
  if (typeof invoker !== "string") return invoker;
  const loaded = await loadConfigFile(options.configPath);
  if (loaded.kind === "workspace") {
    return resolveMachineUser({ value: invoker, auths: machineUserAuths(loaded) });
  }
  const { config } = loaded;
  const { application } = await options.client.getApplication({
    workspaceId: options.workspaceId,
    applicationName: config.name,
  });
  const authNamespace = application?.authNamespace || config.auth?.name;
  if (!authNamespace) {
    throw CLIError({
      code: "AUTH_CONFIG_REQUIRED",
      message: `Application ${config.name} does not have an auth configuration.`,
    });
  }
  return resolveMachineUser({
    value: invoker,
    auths: [{ name: authNamespace, machineUsers: undefined }],
  });
}

/**
 * Start a workflow looked up by name, resolving the machine user from the
 * flag, environment, or profile default. Backs the `workflow start` command;
 * programmatic callers use {@link startWorkflow} with a workflow definition.
 * @param deps - Platform access
 * @param options - Start options keyed by workflow name
 * @returns Start result with wait helper
 */
export async function startWorkflowByName(
  deps: CliDeps,
  options: StartWorkflowByNameOptions,
): Promise<StartWorkflowResultWithWait> {
  const machineUser = await loadMachineUserName({
    machineUser: options.machineUser,
    machineUserSource: options.machineUserSource,
    profile: options.profile,
  });
  if (!machineUser) {
    throw CLIError({
      code: "MACHINE_USER_REQUIRED",
      message: "Machine user is required.",
      suggestion:
        "Specify --machine-user, set TAILOR_PLATFORM_MACHINE_USER_NAME, or set a profile default with 'tailor profile update <profile> --machine-user <name>'.",
    });
  }

  const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
    profile: options.profile,
    workspaceId: options.workspaceId,
  });

  return await startWorkflowCore({
    client,
    workspaceId,
    workflowName: options.name,
    invoker: await resolveStartInvoker({
      client,
      workspaceId,
      configPath: options.configPath,
      invoker: machineUser,
    }),
    arg: options.arg,
    interval: options.interval,
  });
}

/**
 * Start a workflow and return a handle to wait for completion.
 * @param options - Start options
 * @returns Start result with wait helper
 */
export async function startWorkflow<W extends WorkflowLike>(
  options: StartWorkflowTypedOptions<W>,
): Promise<StartWorkflowResultWithWait> {
  return await startWorkflowWith(defaultCliDeps, options);
}

/**
 * {@link startWorkflow} with the given Platform access.
 * @param deps - Platform access
 * @param options - Start options
 * @returns Start result with wait helper
 */
export async function startWorkflowWith<W extends WorkflowLike>(
  deps: CliDeps,
  options: StartWorkflowTypedOptions<W>,
): Promise<StartWorkflowResultWithWait> {
  return await withCallSignal(options.signal, async (call) => {
    const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
      profile: options.profile,
      workspaceId: options.workspaceId,
      call,
    });
    return await startWorkflowCore({
      client,
      workspaceId,
      workflowName: options.workflow.name,
      invoker: await resolveStartInvoker({
        client,
        workspaceId,
        configPath: options.configPath,
        invoker: options.invoker,
      }),
      arg: options.arg,
      interval: options.interval,
    });
  });
}
