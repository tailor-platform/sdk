import { Code, ConnectError } from "@connectrpc/connect";
import { arg } from "@politty/zod";
import { z } from "zod";
import { configArg, confirmationArgs, formatConfigArg, recoveryContextArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { assertWritable } from "#/cli/args/readonly-guard";
import { configApplications, requireApplication } from "#/cli/config/config-applications";
import { declaredNamespaces, ownedNamespaces } from "#/cli/config/config-file";
import { loadConfigFile } from "#/cli/config/config-loader";
import { CLIError, formatCommandHint, internalError } from "#/cli/errors/errors";
import { loadAccessToken } from "#/cli/platform/context";
import { cliDeps, type CliDeps } from "#/cli/platform/deps";
import { waitForCloneApplicationData } from "#/cli/tailordb/migrate/test-runtime";
import { logger } from "#/cli/ui/logger";
import { printMutationResult } from "#/cli/ui/mutation-result";
import { prompt } from "#/cli/ui/prompt";
import { omitUndefined } from "#/utils/omit-undefined";
import {
  cloneWorkspaceArgs,
  formatElapsed,
  hintOnInterrupt,
  reportStatus,
  resumeHint,
} from "./shared";

interface TargetNamespaces {
  /** `tailordb truncate` scopes that empty the application's namespaces this project owns. */
  truncateScopes: string[];
  /** Namespaces the config declares `external: true`. */
  external: string[];
}

interface CloneOptions {
  sourceWorkspaceId: string;
  targetWorkspaceId: string;
  name: string;
  config?: string | undefined;
  /** TailorDB namespaces of the application, when the config names it. */
  namespaces?: TargetNamespaces | undefined;
  copyFiles?: boolean | undefined;
  copyIdpUsers?: boolean | undefined;
  noWait?: boolean | undefined;
  profile?: string | undefined;
}

function namespaceScope(namespace: string): string {
  return `--namespace=${namespace}`;
}

const IDP_USER_REMOVAL_HINT = "with --copy-idp-users, remove IdP users from the target separately.";

function emptyTargetHint(options: CloneOptions, configArgs: string[]): string {
  const { namespaces } = options;
  if (!namespaces) {
    return `To empty the target's TailorDB namespaces, run tailor tailordb truncate for each namespace of this application, in the project that owns it (see tailor tailordb truncate --help). That does not remove IdP users: ${IDP_USER_REMOVAL_HINT}`;
  }
  const { truncateScopes, external } = namespaces;
  if (truncateScopes.length === 0 && external.length === 0) {
    return `The application exposes no TailorDB namespace, so ${IDP_USER_REMOVAL_HINT}`;
  }
  const contextArgs = recoveryContextArgs({
    workspaceId: options.targetWorkspaceId,
    profile: options.profile,
  });
  const truncateHint = (scope: string, extraArgs: string[]) =>
    formatCommandHint({
      command: "tailor",
      args: ["tailordb", "truncate", scope, ...contextArgs, ...extraArgs],
    });
  const hints: string[] = [];
  if (truncateScopes.length > 0) {
    const commands = truncateScopes.map((scope) => truncateHint(scope, configArgs));
    hints.push(
      `To empty the application's TailorDB namespaces that this project owns, run ${commands.join(" and ")}.`,
    );
  }
  if (external.length > 0) {
    const commands = external.map((namespace) => truncateHint(namespaceScope(namespace), []));
    hints.push(
      `When the error says that an external namespace (${external.join(", ")}) already contains data, run ${commands.join(" or ")} in the project that owns it, adding --config when its config is not tailor.config.ts. The next clone copies that namespace again, its files only with --copy-files.`,
    );
  }
  hints.push(`Truncating does not remove IdP users: ${IDP_USER_REMOVAL_HINT}`);
  return hints.join(" ");
}

type CloneTarget = Pick<CloneOptions, "name" | "namespaces">;

interface CloneTargetParams {
  /** `--name`, when given. */
  name: string | undefined;
  /** `--config`, when given. */
  configPath: string | undefined;
}

async function cloneTarget(params: CloneTargetParams): Promise<CloneTarget> {
  const { name, configPath } = params;
  if (name !== undefined) return { name };
  const loaded = await loadConfigFile(configPath);
  const application = requireApplication({
    config: configApplications(loaded),
    name: undefined,
    option: "--name <application>",
  });
  const owned = ownedNamespaces(loaded);
  return {
    name: application.name,
    namespaces: {
      truncateScopes:
        application.tailordbNamespaces?.map(namespaceScope) ?? (owned.length > 0 ? ["--all"] : []),
      external: declaredNamespaces(loaded).filter((namespace) => !owned.includes(namespace)),
    },
  };
}

async function $clone(deps: CliDeps, options: CloneOptions & { yes?: boolean }) {
  const configArg = formatConfigArg(options.config);
  const configArgs = configArg ? [configArg] : [];
  if (options.sourceWorkspaceId === options.targetWorkspaceId) {
    throw CLIError({
      code: "DATA_CLONE_SAME_WORKSPACE",
      message: "The source and target workspaces must be different.",
      command: "data clone",
    });
  }

  const client = await deps.initOperatorClient(await loadAccessToken({ profile: options.profile }));
  try {
    await client.getApplication({
      workspaceId: options.targetWorkspaceId,
      applicationName: options.name,
    });
  } catch (error) {
    if (error instanceof ConnectError && error.code === Code.NotFound) {
      throw CLIError({
        code: "DATA_CLONE_TARGET_APPLICATION_NOT_FOUND",
        message: `Application "${options.name}" was not found in the target workspace "${options.targetWorkspaceId}".`,
        suggestion: options.namespaces
          ? "Check --to and that you have access to the target workspace, and deploy the application to it first so it has the same namespaces and schema."
          : `Check --to and that you have access to the target workspace, and deploy the application "${options.name}" to it first so it has the same namespaces and schema.`,
        ...(options.namespaces
          ? {
              next: {
                command: "tailor",
                args: [
                  "deploy",
                  ...recoveryContextArgs({
                    workspaceId: options.targetWorkspaceId,
                    profile: options.profile,
                  }),
                  ...configArgs,
                ],
              },
            }
          : {}),
        command: "data clone",
        cause: error,
      });
    }
    throw error;
  }

  if (!options.yes) {
    const confirmation = await prompt.confirm({
      message: `This will copy the data of application "${options.name}" from workspace "${options.sourceWorkspaceId}" to workspace "${options.targetWorkspaceId}". Continue?`,
      default: false,
    });
    if (!confirmation) {
      throw CLIError({ code: "DATA_CLONE_CANCELLED", message: "Data clone cancelled." });
    }
  }

  let operationId: string;
  try {
    const response = await client.cloneApplicationData(
      omitUndefined({
        sourceWorkspaceId: options.sourceWorkspaceId,
        sourceApplicationName: options.name,
        targetWorkspaceId: options.targetWorkspaceId,
        targetApplicationName: options.name,
        copyFiles: options.copyFiles,
        copyIdpUsers: options.copyIdpUsers,
      }),
    );
    operationId = response.operationId;
  } catch (error) {
    if (error instanceof ConnectError && error.code === Code.Unimplemented) {
      throw CLIError({
        code: "DATA_CLONE_UNAVAILABLE",
        message: "Application data clone is not enabled for this platform.",
        command: "data clone",
        cause: error,
      });
    }
    if (error instanceof ConnectError && error.code === Code.FailedPrecondition) {
      throw CLIError({
        code: "DATA_CLONE_PRECONDITION_FAILED",
        message: error.rawMessage,
        suggestion: `A clone needs both workspaces in the same region with the same namespaces, a matching TailorDB schema (deploy the same version to the target first), and an empty target for every copy type in scope. ${emptyTargetHint(options, configArgs)}`,
        command: "data clone",
        cause: error,
      });
    }
    if (error instanceof ConnectError && error.code === Code.NotFound) {
      throw CLIError({
        code: "DATA_CLONE_NOT_FOUND",
        message: error.rawMessage,
        suggestion:
          "Check that --from and --to are workspace IDs you can access and that the application exists in the source workspace.",
        command: "data clone",
        cause: error,
      });
    }
    throw error;
  }
  if (!operationId) {
    throw internalError("Application data clone returned no operation ID.");
  }
  logger.info(`Clone started (operation: ${operationId})`);
  const ref = {
    sourceWorkspaceId: options.sourceWorkspaceId,
    targetWorkspaceId: options.targetWorkspaceId,
    operationId,
    profile: options.profile,
  };
  if (options.noWait) {
    logger.info(`The clone keeps running on the platform. To wait for it: ${resumeHint(ref)}`);
    return { operationId, status: "started" };
  }
  const startedAt = Date.now();
  await hintOnInterrupt(ref, () =>
    waitForCloneApplicationData(client, {
      sourceWorkspaceId: ref.sourceWorkspaceId,
      targetWorkspaceId: ref.targetWorkspaceId,
      operationId,
      timeout: Infinity,
      failedCode: "DATA_CLONE_FAILED",
      onStatus: reportStatus,
    }),
  );
  logger.success(
    `Cloned data of application "${options.name}" from "${options.sourceWorkspaceId}" to "${options.targetWorkspaceId}" in ${formatElapsed(Date.now() - startedAt)}`,
  );
  return { operationId, status: "completed" };
}

export const cloneCommand = defineAppCommand({
  name: "clone",
  description:
    "Clone the data of an application (TailorDB namespaces registered in its subgraph) from one workspace to another.",
  notes: `
The platform rejects the clone with a failed precondition unless all of the following hold:
- The source and target workspaces are in the same region.
- The target workspace has the same namespaces as the source.
- The TailorDB schema of the target matches the source, so deploy the same version to the target first.
- The target is empty for every namespace and copy type in scope (TailorDB records, plus files and IdP users when \`--copy-files\` / \`--copy-idp-users\` are given).

The command waits until the clone finishes. Pressing Ctrl+C or passing --no-wait does not stop the clone, which keeps running on the platform. Use \`tailor data operation get --wait\` with the operation ID printed at the start to keep waiting, or without --wait to check the status once.

With --json, the result carries \`status\`: \`completed\` once the clone has finished, or \`started\` with --no-wait.
`,
  args: z.strictObject({
    ...confirmationArgs,
    profile: arg(z.string().optional(), {
      alias: "p",
      description: "Workspace profile",
      env: "TAILOR_PLATFORM_PROFILE",
      completion: { type: "none" },
    }),
    ...cloneWorkspaceArgs,
    name: arg(z.string().optional(), {
      alias: "n",
      description:
        "Application name, the same in the source and the target workspace (default: the only application in the config file)",
      completion: { type: "none" },
    }),
    ...configArg,
    "copy-files": arg(z.boolean().default(false), {
      description: "Also copy TailorDB file content",
    }),
    "copy-idp-users": arg(z.boolean().default(false), {
      description: "Also copy IdP users, including their passwords",
    }),
    "no-wait": arg(z.boolean().default(false), {
      description: "Start the clone and exit without waiting for it to finish",
    }),
  }),
  run: async (args) => {
    await assertWritable({ profile: args.profile });
    const { operationId, status } = await $clone(cliDeps(args), {
      ...(await cloneTarget({ name: args.name, configPath: args.config })),
      sourceWorkspaceId: args.from,
      targetWorkspaceId: args.to,
      config: args.config,
      copyFiles: args["copy-files"],
      copyIdpUsers: args["copy-idp-users"],
      noWait: args["no-wait"],
      profile: args.profile,
      yes: args.yes,
    });
    printMutationResult({
      changed: true,
      sourceWorkspaceId: args.from,
      targetWorkspaceId: args.to,
      operationId,
      status,
    });
  },
});
