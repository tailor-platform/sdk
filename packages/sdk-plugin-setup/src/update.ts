import { errorToJson, logger } from "@tailor-platform/sdk/cli";
import { envelopeText } from "@tailor-platform/shared/plugin-error";
import { setupAutofix, type AutofixSetupInputs, type AutofixSetupOptions } from "./autofix";
import {
  setupTarget,
  type BranchSetupInputs,
  type PreviewSetupInputs,
  type SetupOutput,
  type SetupRun,
  type SetupTargetOptions,
  type TagSetupInputs,
} from "./generate";
import {
  AUTOFIX_LABEL,
  managedWorkflows,
  readManagedLock,
  targetWorkflows,
  type LockAutofix,
  type LockInputs,
  type LockTarget,
} from "./lock";
import {
  isAutofixCodemod,
  isCopilotAuth,
  isPackageManager,
  type PackageManager,
  type PreviewRequirement,
} from "./templates";

// Not `setup check`'s `!== false`: an entry without the flag may hold an explicit
// branch, and re-detecting it would silently move the deploy trigger.
function recordedBranchUnlessDetected(inputs: LockInputs): string | undefined {
  return inputs.branchAutoDetected === true ? undefined : (inputs.branch ?? undefined);
}

function recordedPackageManagerUnlessDetected(
  inputs: Pick<LockInputs, "packageManager" | "packageManagerAutoDetected">,
): PackageManager | undefined {
  if (inputs.packageManagerAutoDetected !== false) return undefined;
  if (!isPackageManager(inputs.packageManager)) {
    throw new Error(
      `.github/tailor.lock records the unsupported package manager ` +
        `${JSON.stringify(inputs.packageManager)}. Re-run its \`tailor setup ci\` subcommand ` +
        "with --package-manager.",
    );
  }
  return inputs.packageManager;
}

function recordedCodemod(inputs: LockAutofix["inputs"]): {
  codemod: AutofixSetupInputs["codemod"];
  copilotAuth: AutofixSetupInputs["copilotAuth"];
} {
  const { codemod, copilotAuth } = inputs;
  if (codemod !== undefined && !isAutofixCodemod(codemod)) {
    throw new Error(
      `.github/tailor.lock records the unsupported codemod mode ${JSON.stringify(codemod)}. ` +
        "Re-run `tailor setup ci autofix` with --codemod.",
    );
  }
  if (copilotAuth !== undefined && !isCopilotAuth(copilotAuth)) {
    throw new Error(
      `.github/tailor.lock records the unsupported Copilot auth ${JSON.stringify(copilotAuth)}. ` +
        "Re-run `tailor setup ci autofix` with --copilot-auth.",
    );
  }
  return { codemod, copilotAuth };
}

/**
 * Read the requirement of a preview target recorded before `require` existed: those workflows
 * always skipped drafts, and deployed only labeled PRs when `requirePreviewLabel` was set.
 * @param inputs - Inputs recorded in the lock
 * @returns The requirement that reproduces the recorded workflow, as nearly as one can
 */
function legacyPreviewRequirement(inputs: LockInputs): PreviewRequirement {
  return inputs.requirePreviewLabel ? "label" : "ready";
}

/**
 * Translate a lock entry back into the setup options that regenerate it.
 * @param target - Lock entry to regenerate
 * @param common - Options shared by every target in this update run
 * @returns The setup options to regenerate this entry with
 */
export function planUpdate(target: LockTarget, common: SetupOutput): SetupTargetOptions {
  const { kind, workspaceName, inputs } = target;
  const dir = inputs.apps ? inputs.apps.map((app) => app.dir) : inputs.dir;
  const base = {
    workspaceName,
    dir,
    environment: inputs.environment,
    packageManager: recordedPackageManagerUnlessDetected(inputs),
    seed: inputs.seed || undefined,
    ...common,
  };

  switch (kind) {
    case "branch":
      return {
        kind,
        ...base,
        branch: recordedBranchUnlessDetected(inputs),
        extraPaths: inputs.paths,
        erdPreview: inputs.erdPreview ?? false,
        ghes: inputs.ghes ?? false,
        prArtifacts: inputs.prArtifacts ?? false,
        architecturePreview: inputs.architecturePreview ?? false,
        migrationTest: inputs.migrationTest,
        migrationTestLabel: inputs.migrationTestLabel,
        migrationTestEnvironment: inputs.migrationTestEnvironment,
        migrationTestData: inputs.migrationTestData,
        splitPlanEnvironment: inputs.splitPlanEnvironment,
        restrictDispatch: inputs.restrictDispatch ?? false,
      } satisfies Record<keyof BranchSetupInputs, unknown>;
    case "tag":
      return {
        kind,
        ...base,
        tagPattern: inputs.tagPattern ?? "v*",
        branch: inputs.branch ?? undefined,
        restrictDispatch: inputs.restrictDispatch ?? false,
      } satisfies Record<keyof TagSetupInputs, unknown>;
    case "preview":
      return {
        kind,
        ...base,
        branch: recordedBranchUnlessDetected(inputs),
        extraPaths: inputs.paths,
        region: inputs.region ?? "",
        require:
          inputs.require === undefined
            ? legacyPreviewRequirement(inputs)
            : (inputs.require ?? undefined),
        prArtifacts: inputs.prArtifacts ?? false,
      } satisfies Record<keyof PreviewSetupInputs, unknown>;
  }
}

/**
 * Translate the lock's autofix entry back into the setup options that regenerate it.
 * @param autofix - Autofix entry to regenerate
 * @param common - Options shared by every workflow in this update run
 * @returns The setup options to regenerate the autofix workflow with
 */
function planAutofixUpdate(autofix: LockAutofix, common: SetupOutput): AutofixSetupOptions {
  const { provider, securefixServerRepository, dirs } = autofix.inputs;
  return {
    provider,
    securefixServerRepository,
    ...recordedCodemod(autofix.inputs),
    dir: dirs,
    packageManager: recordedPackageManagerUnlessDetected(autofix.inputs),
    ...common,
  } satisfies Record<keyof AutofixSetupInputs, unknown>;
}

export type UpdateOptions = Omit<SetupRun, "loadConfigName">;

// Not the SDK's errorSummary: it is not exported from @tailor-platform/sdk/cli,
// and importing it would make this plugin require a newer SDK.
function failureSummary(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const { message, suggestion } = envelopeText(error, errorToJson);
  const { details } = error as { details?: unknown };
  const labelled = (label: string, value: unknown) =>
    typeof value === "string" && value.length > 0 ? [`${label}: ${value}`] : [];
  return [message, ...labelled("Details", details), ...labelled("Suggestion", suggestion)].join(
    "\n",
  );
}

/**
 * Regenerate every workflow recorded in `.github/tailor.lock` with the inputs it
 * was generated with. A workflow that cannot be regenerated does not stop the
 * others; all of them are reported together at the end.
 * @param options - Update options
 */
export async function setupUpdate(options: UpdateOptions): Promise<void> {
  const { force, outputDir, ...loaders } = options;
  const lock = readManagedLock(outputDir);

  const failures: { message: string; workflows: number }[] = [];
  for (const target of lock.targets) {
    const label = `[${target.kind} ${target.workspaceName}]`;
    try {
      await setupTarget({ ...planUpdate(target, { force, outputDir }), ...loaders });
    } catch (error) {
      failures.push({
        message: `${label} ${failureSummary(error)}`,
        workflows: targetWorkflows(target).length,
      });
    }
  }
  if (lock.autofix) {
    try {
      await setupAutofix(planAutofixUpdate(lock.autofix, { force, outputDir }));
    } catch (error) {
      failures.push({ message: `[${AUTOFIX_LABEL}] ${failureSummary(error)}`, workflows: 1 });
    }
  }

  const total = managedWorkflows(readManagedLock(outputDir)).length;
  const failed = failures.reduce((sum, failure) => sum + failure.workflows, 0);
  const updated = total - failed;
  if (failures.length === 0) {
    logger.newline();
    logger.success(`Updated ${String(updated)} workflow(s). Review and commit the changes.`);
    return;
  }
  throw new Error(
    `${String(failed)} workflow(s) could not be updated ` +
      `(${String(updated)} of ${String(total)} updated):\n` +
      failures.map(({ message }) => `  ${message.replaceAll("\n", "\n    ")}`).join("\n") +
      "\nAddress each one above, then re-run `tailor setup update`.",
  );
}
