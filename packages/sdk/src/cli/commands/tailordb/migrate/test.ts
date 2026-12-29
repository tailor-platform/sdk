import { arg } from "@politty/zod";
import { z } from "zod";
import {
  deployLockWaitTimeout,
  deploymentArgs,
  durationArg,
  locationIds,
  parseDuration,
  recoveryContextArgs,
  workspaceDeployLockArgs,
} from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { parseOptions } from "#/cli/args/parse-options";
import { assertWritable } from "#/cli/args/readonly-guard";
import { isRefusedByRecords } from "#/cli/deploy/tailordb/migration-local-definitions";
import { getErrorDiagnostics, withErrorDiagnostics } from "#/cli/errors/error-diagnostics";
import {
  CLIError,
  errorSuggestion,
  formatCommandHint,
  isCLIError,
  toError,
} from "#/cli/errors/errors";
import { untilInterrupted } from "#/cli/platform/deploy-lock-command";
import { cliDeps, type CliDeps } from "#/cli/platform/deps";
import { MAX_DEADLINE_DELAY_MS } from "#/cli/platform/read-within-deadline";
import {
  assertCloneTargetRegion,
  assertTargetWorkspaceDiffers,
  createMigrationTestDependencies,
} from "#/cli/tailordb/migrate/test-runtime";
import { logBetaWarning } from "#/cli/ui/beta";
import { logger } from "#/cli/ui/logger";
import { ttlArg, ttlLimit } from "#/cli/workspace/age";
import { assertDefined } from "#/utils/assert";
import type { CLIErrorCode } from "#/cli/errors/codes";
import type {
  MigrationTestDependencies,
  MigrationTestOptions,
  MigrationTestResult,
} from "#/cli/tailordb/migrate/test-types";
export type {
  MigrationTestDependencies,
  MigrationTestOptions,
  MigrationTestResult,
  PreparedMigrationTest,
} from "#/cli/tailordb/migrate/test-types";

const DEFAULT_WORKSPACE_TTL = "24h";

const TEST_AGAIN =
  "Fix the failure and run `tailor tailordb migration test` again with the same options.";
const TEST_AGAIN_IN_EMPTY_TARGET =
  "Fix the failure and run `tailor tailordb migration test` again, with an empty workspace as `--target-workspace-id` and the other options unchanged.";

/** Failures of a test's deploys that `tailor deploy` says to deploy again after, or gives no suggestion for. */
const TEST_AGAIN_AFTER = new Set<CLIErrorCode>([
  "DEPLOY_PLAN_STALE",
  "MIGRATION_CHECKPOINT_CONFLICT",
  "MIGRATION_CHECKPOINT_UNVERIFIED",
  "MIGRATION_FAILED",
  "MIGRATION_OUTCOME_UNKNOWN",
  "MIGRATION_PARTIALLY_APPLIED",
  "MIGRATION_ROLLED_BACK",
]);

function testAgainAdvice(error: Error, testAgain: string): string | undefined {
  const adviceOf = (failure: unknown) =>
    failure instanceof Error ? getErrorDiagnostics(failure).suggestion : undefined;
  const given = errorSuggestion(error);
  if (given?.includes(testAgain)) return given;
  const replaced = isCLIError(error) && TEST_AGAIN_AFTER.has(error.code);
  if (!replaced && !isRefusedByRecords(error)) return undefined;
  return [adviceOf(replaced ? error.cause : error), testAgain].filter(Boolean).join(" ");
}

function suggestTestingAgain(error: Error, testAgain: string, leftWorkspace: string): Error {
  const advice = testAgainAdvice(error, testAgain);
  if (!advice) return error;
  const suggestion = [advice, leftWorkspace].filter(Boolean).join(" ");
  if (isCLIError(error)) Object.assign(error, { suggestion });
  return withErrorDiagnostics(error, { suggestion });
}

/**
 * Run pending migrations against an isolated target workspace.
 * @param options - Migration test options
 * @param dependencies - Runtime operations used by the migration test
 * @returns Migration test result
 */
export async function runMigrationTest(
  options: MigrationTestOptions,
  dependencies: MigrationTestDependencies,
): Promise<MigrationTestResult> {
  if (options.targetWorkspaceId && !options.yes) {
    throw CLIError({
      code: "MIGRATION_TEST_OPTIONS_INVALID",
      message: "--target-workspace-id requires --yes because the target may be overwritten.",
      command: "tailordb migration test",
    });
  }
  if (options.keep && options.targetWorkspaceId) {
    throw CLIError({
      code: "MIGRATION_TEST_OPTIONS_INVALID",
      message:
        "--keep applies only to automatically created workspaces; a designated target is always retained.",
      command: "tailordb migration test",
    });
  }
  if (options.keepTtl !== undefined && !options.keep) {
    throw CLIError({
      code: "MIGRATION_TEST_OPTIONS_INVALID",
      message: "--keep-ttl was given without --keep.",
      suggestion: "Pass --keep together with --keep-ttl, or remove --keep-ttl.",
      command: "tailordb migration test",
    });
  }
  if (options.cloneTimeout !== undefined && options.data !== "clone") {
    throw CLIError({
      code: "MIGRATION_TEST_OPTIONS_INVALID",
      message: "--clone-timeout was given without --data clone.",
      suggestion: "Pass --data clone, or remove --clone-timeout.",
      command: "tailordb migration test",
    });
  }
  if (options.cloneTimeout !== undefined && options.cloneTimeout > MAX_DEADLINE_DELAY_MS) {
    throw CLIError({
      code: "MIGRATION_TEST_OPTIONS_INVALID",
      message: `--clone-timeout must not exceed ${MAX_DEADLINE_DELAY_MS} ms (about 24 days).`,
      suggestion: "Use a shorter --clone-timeout.",
      command: "tailordb migration test",
    });
  }
  if (options.assertionNamespace && !options.assertionPath) {
    throw CLIError({
      code: "MIGRATION_TEST_OPTIONS_INVALID",
      message: "--assert is required when --assert-namespace is provided.",
      command: "tailordb migration test",
    });
  }

  const prepared = await dependencies.prepare(options);
  assertTargetWorkspaceDiffers(prepared.sourceWorkspaceId, options.targetWorkspaceId);
  if (options.data === "clone" && options.targetWorkspaceId) {
    const target = assertDefined(
      prepared.designatedTarget,
      "designated clone target was not loaded during preparation",
    );
    assertCloneTargetRegion(prepared.temporaryWorkspace.region, target.region);
  }
  const temporary = options.targetWorkspaceId === undefined;
  const workspace = temporary
    ? await dependencies.createWorkspace(prepared)
    : {
        id: assertDefined(options.targetWorkspaceId, "designated target workspace missing"),
        name: undefined,
        createdAt: undefined,
      };
  const expiryTtl = options.keepTtl ?? (options.keep ? undefined : DEFAULT_WORKSPACE_TTL);
  let expiryRecorded = false;
  if (temporary && expiryTtl !== undefined) {
    try {
      await dependencies.recordWorkspaceExpiry(workspace.id, expiryTtl, workspace.createdAt);
      expiryRecorded = true;
    } catch (expiryError) {
      logger.warn(
        `Failed to record an expiry on temporary workspace ${workspace.id}: ${expiryError instanceof Error ? expiryError.message : String(expiryError)}`,
      );
      logger.log(
        `Record one with ${formatCommandHint({
          command: "tailor",
          args: [
            "workspace",
            "ttl",
            "set",
            "--ttl",
            expiryTtl,
            ...recoveryContextArgs({ workspaceId: workspace.id, profile: options.profile }),
          ],
        })}.`,
      );
    }
  }
  const testAgain = temporary ? TEST_AGAIN : TEST_AGAIN_IN_EMPTY_TARGET;
  let primaryError: unknown;
  let failed = false;
  let deleted = false;

  try {
    const target = { prepared, targetWorkspaceId: workspace.id };
    await dependencies.lockTarget(workspace.id, async () => {
      await dependencies.deployBaseline({ ...target, testAgain });

      const dataTarget = {
        ...target,
        sourceWorkspaceId: prepared.sourceWorkspaceId,
        applicationName: prepared.sourceApplicationName,
        cloneTimeout: options.cloneTimeout,
      };
      if (options.data === "clone") {
        await dependencies.cloneData(dataTarget);
      } else {
        await dependencies.seedData(dataTarget);
      }

      const scriptTarget = { ...target, testAgain, machineUser: options.machineUser };
      await dependencies.deployMigrations(scriptTarget);
      if (options.assertionPath) {
        await dependencies.runAssertion({
          ...target,
          assertionPath: options.assertionPath,
          assertion: assertDefined(prepared.assertion, "assertion missing after preparation"),
        });
      }
    });
  } catch (error) {
    primaryError = error;
    failed = true;
  }

  if (temporary && options.keep) {
    logger.info(
      `Keeping temporary workspace ${workspace.name ?? workspace.id}${expiryRecorded ? `; it can be pruned after ${expiryTtl}` : ""}.`,
    );
  } else if (temporary) {
    try {
      await dependencies.deleteWorkspace(workspace.id);
      deleted = true;
    } catch (cleanupError) {
      if (!failed) {
        throw CLIError({
          code: "MIGRATION_TEST_WORKSPACE_CLEANUP_FAILED",
          message: `Failed to delete temporary workspace ${workspace.id}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
          suggestion: options.profile
            ? `Delete the temporary workspace manually with TAILOR_PLATFORM_PROFILE=${options.profile}.`
            : "Delete the temporary workspace manually.",
          next: {
            command: "tailor",
            args: ["workspace", "delete", ...recoveryContextArgs({ workspaceId: workspace.id })],
          },
          cause: cleanupError,
        });
      }
      logger.warn(
        `Failed to delete temporary workspace ${workspace.id}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
      );
    }
  }
  if (failed) {
    const label = workspace.name ? `${workspace.name} (${workspace.id})` : workspace.id;
    throw suggestTestingAgain(
      toError(primaryError),
      testAgain,
      deleted
        ? ""
        : `Workspace ${label} stays as this test left it. Unless maintenance mode is off, its tables can still refuse GraphQL writes.`,
    );
  }

  return {
    success: true,
    workspaceId: workspace.id,
    ...(workspace.name ? { workspaceName: workspace.name } : {}),
    temporary,
    deleted,
    data: options.data,
    pendingNamespaces: prepared.pendingNamespaces,
    ...(options.assertionPath ? { assertion: "passed" } : {}),
  };
}

async function migrationTest(deps: CliDeps, options: MigrationTestOptions): Promise<void> {
  logBetaWarning("tailordb migration");
  const result = await runMigrationTest(options, createMigrationTestDependencies(deps));
  if (logger.jsonMode) {
    logger.out(result);
    return;
  }
  logger.success(
    `Pending migrations completed in workspace ${result.workspaceName ?? result.workspaceId}.`,
  );
}

const locationIdsSchema = z.strictObject({
  organizationId: z.uuid({ error: "organization-id must be a valid UUID" }).optional(),
  folderId: z.uuid({ error: "folder-id must be a valid UUID" }).optional(),
});

export const testCommand = defineAppCommand({
  name: "test",
  description:
    "Test pending migrations with seed fixtures or cloned data in a temporary workspace.",
  notes:
    "The source workspace is read-only. Without --target-workspace-id, the command creates a workspace in the source workspace's region and deletes it after success or failure; pass --keep to retain it for inspection. Right after creating the workspace it records a 24h expiry (unless --keep is given without --keep-ttl), so if the run is interrupted before the command can delete the workspace, workspace prune --expired removes it later. A designated target is retained and requires --yes. Clone mode copies TailorDB records only; it does not copy IdP users or file blobs. With --keep-ttl, the kept workspace records an expiry; it is not deleted automatically, but workspace prune --expired removes it once the expiry has passed. Command-line options take precedence over TAILOR_PLATFORM_ORGANIZATION_ID and TAILOR_PLATFORM_FOLDER_ID, including values loaded by --env-file, and an empty value of either variable is ignored.",
  args: z.strictObject({
    ...deploymentArgs,
    ...workspaceDeployLockArgs,
    yes: arg(z.boolean().default(false), {
      alias: "y",
      description: "Acknowledge that a designated target workspace may be overwritten",
    }),
    data: arg(z.enum(["seed", "clone"]).default("seed"), {
      description: "Data source for the migration test (seed or clone)",
    }),
    "target-workspace-id": arg(z.uuid().optional(), {
      description: "Existing throwaway workspace to retain after the test (requires --yes)",
    }),
    keep: arg(z.boolean().default(false), {
      description: "Keep the automatically created workspace after the test",
    }),
    "organization-id": arg(z.string().optional(), {
      description:
        "Organization to create the temporary workspace in, at its root unless --folder-id is given (default: the source workspace's organization and folder). With --target-workspace-id, must match the target's organization",
      env: "TAILOR_PLATFORM_ORGANIZATION_ID",
    }),
    "folder-id": arg(z.string().optional(), {
      description:
        "Folder to create the temporary workspace in (default: the source workspace's folder). Requires --organization-id when the source workspace is not in an organization. With --target-workspace-id, must match the target's folder",
      env: "TAILOR_PLATFORM_FOLDER_ID",
    }),
    assert: arg(z.string().optional(), {
      description: "Path to a TypeScript assertion script to run after migrations",
      completion: { type: "file", extensions: ["ts"] },
    }),
    "assert-namespace": arg(z.string().optional(), {
      description: "TailorDB namespace exposed to the assertion script",
    }),
    "keep-ttl": arg(ttlArg.optional(), {
      description: `Record an expiry on the kept workspace, e.g. 24h or 7d (${ttlLimit}), so workspace prune --expired can delete it (requires --keep)`,
      completion: { type: "none" },
    }),
    "clone-timeout": arg(durationArg.optional(), {
      description:
        "How long to wait for the clone to finish with --data clone, e.g. 30s or 10m (default: 30m)",
      completion: { type: "none" },
    }),
    "machine-user": arg(z.string().min(1).optional(), {
      description:
        "Machine user for seed, migration, and assertion script execution: its name, or `<auth>/<name>` to name its Auth service too",
    }),
  }),
  gracefulShutdown: true,
  run: (args) =>
    untilInterrupted(args, async () => {
      await assertWritable({ profile: args.profile });
      await migrationTest(cliDeps(args), {
        configPath: args.config,
        workspaceId: args["workspace-id"],
        profile: args.profile,
        data: args.data,
        targetWorkspaceId: args["target-workspace-id"],
        keep: args.keep,
        keepTtl: args["keep-ttl"],
        ...parseOptions(locationIdsSchema, locationIds(args)),
        assertionPath: args.assert,
        assertionNamespace: args["assert-namespace"],
        machineUser: args["machine-user"],
        cloneTimeout:
          args["clone-timeout"] === undefined ? undefined : parseDuration(args["clone-timeout"]),
        lockWaitTimeout: deployLockWaitTimeout(args),
        yes: args.yes,
      });
    }),
});
