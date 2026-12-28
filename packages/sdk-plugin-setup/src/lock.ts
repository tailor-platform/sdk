import { createHash } from "node:crypto";
import * as fs from "node:fs";
import {
  type AppIds,
  parseAppIds,
  parseLockWorkspaces,
  TAILOR_LOCK_FILENAME,
} from "@tailor-platform/sdk/cli";
import * as path from "pathe";
import { planEnvironmentOf, type AutofixProvider } from "./templates";

/**
 * Highest lock schema version this plugin understands. Pinned here rather than
 * read from the SDK so an SDK that moves the format on refuses to let an older
 * plugin rewrite the lock.
 */
export const LOCK_VERSION = 3;

const LOCK_FILENAME = TAILOR_LOCK_FILENAME;

function assertSafeLockPath(outputDir: string): void {
  for (const relativePath of [".github", LOCK_FILENAME]) {
    try {
      if (fs.lstatSync(path.join(outputDir, relativePath)).isSymbolicLink()) {
        throw new Error(`Refusing to use ${LOCK_FILENAME}: "${relativePath}" is a symbolic link.`);
      }
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") continue;
      throw error;
    }
  }
}

export type TargetKind = "branch" | "tag" | "preview";

type LockApp = {
  dir: string;
  /** Whether this app's tailor-migration-drift-check step was generated (branch/tag only). */
  migrationDriftCheck?: boolean;
  /** Whether this app's tailor-seed-validate step was generated (branch/tag only). */
  seedValidate?: boolean;
  /** TailorDB namespaces this app owns, when ERD preview is enabled (branch only). */
  erdNamespaces?: string[];
};

export type LockInputs = {
  branch: string | null;
  /** True when `branch` was auto-detected (no explicit branch flag). */
  branchAutoDetected?: boolean;
  tagPattern: string | null;
  environment: string;
  dir: string;
  packageManager: string;
  /**
   * False when `packageManager` was set with `--package-manager`. Entries written before
   * the flag existed lack it and were detected.
   */
  packageManagerAutoDetected?: boolean;
  /** For `preview` kind: workspace region used when creating the preview workspace. */
  region?: string;
  /**
   * For `preview` kind: what a PR must satisfy before its preview deploys. `ready` skips draft
   * PRs and deploys once the draft is marked ready for review; `label` deploys only PRs labeled
   * `tailor:preview`. Null means every PR, drafts included.
   */
  require?: "ready" | "label" | null;
  /**
   * For `preview` kind, written by versions that predate `require`: true means only PRs labeled
   * `tailor:preview` deployed. Those versions always skipped drafts. Read by `update`, never
   * written.
   */
  requirePreviewLabel?: boolean;
  /**
   * For branch/tag/preview targets given several `--dir`: each app deployed in the one
   * multi-config run, in order. `dir` is then ".".
   */
  apps?: LockApp[];
  /** For branch/preview targets: `--paths` patterns added to the app directories' filter. */
  paths?: string[];
  erdPreview?: boolean;
  erdNamespaces?: string[];
  /** For branch targets: whether `--ghes` was given. Absent means github.com. */
  ghes?: boolean;
  /** For branch and preview targets: whether `--pr-artifacts` was given. */
  prArtifacts?: boolean;
  /** For branch targets: whether `--architecture-preview` was given. */
  architecturePreview?: boolean;
  /** For branch targets: whether the label-triggered migration test job was generated. */
  migrationTest?: boolean;
  /** For branch targets with a migration test: the PR label that triggers it. */
  migrationTestLabel?: string;
  /** For branch targets with a migration test: its dedicated GitHub Environment, if any. */
  migrationTestEnvironment?: string;
  /** For branch targets with a migration test: `seed` when it loads seed data. Absent means cloned data. */
  migrationTestData?: "seed";
  /** For branch targets: whether the plan job runs in its own `<environment>-plan` environment. */
  splitPlanEnvironment?: boolean;
  /** Whether tailor-migration-drift-check was generated (config had namespaces with migrations). */
  migrationDriftCheck?: boolean;
  /** Whether tailor-seed-validate was generated (config used seedPlugin). */
  seedValidate?: boolean;
  /** Whether manual dispatch may deploy only the target branch or a tag (branch/tag). */
  restrictDispatch?: boolean;
  /** Present when the deploy job seeds the workspace (`--seed`), with the `--seed-dataset` names. */
  seed?: { datasets: string[] };
};

/** A generated workflow file, as the lock records it. */
export type ManagedWorkflow = {
  /** outputDir-relative, posix-separated path to the generated workflow file. */
  file: string;
  templateVersion: number;
  /** Managed job/step ids: jobs as `<job>`, steps as `<job>/<step>`. */
  generatedIds: string[];
  /** Per-part hashes of the SDK-managed parts, used to name what a hand edit changed. */
  managedHashes?: Record<string, string>;
  /**
   * `managed-v1:sha256:<hex>` of the SDK-managed parts of the rendered file.
   * Entries written by older plugins hold `sha256:<hex>` of the whole file.
   */
  contentHash: string;
};

export type LockTarget = ManagedWorkflow & {
  kind: TargetKind;
  workspaceName: string;
  inputs: LockInputs;
  /**
   * For `preview` kind: the workflow that deletes a pull request's workspace when the pull
   * request closes. Absent in entries written before it was split out of the preview workflow.
   */
  cleanup?: ManagedWorkflow;
};

export type LockAutofix = ManagedWorkflow & {
  inputs: {
    provider: AutofixProvider;
    /** App directories `tailor generate` runs in. */
    dirs: string[];
    packageManager: string;
    /** False when `packageManager` was set with `--package-manager`. */
    packageManagerAutoDetected: boolean;
    /** For the `securefix` provider: the repository that runs the securefix server workflow. */
    securefixServerRepository?: string;
    /** `--codemod`, recorded when passed. */
    codemod?: string;
    /** For `--codemod copilot`: `--copilot-auth`. */
    copilotAuth?: string;
  };
};

/** How reports and `setup ci env` name the autofix workflow. */
export const AUTOFIX_LABEL = "autofix";

export type LockFile = {
  version: number;
  targets: LockTarget[];
  /** The `setup ci autofix` workflow, kept out of `targets`, whose kinds older plugins switch on. */
  autofix?: LockAutofix;
  /** App ids keyed by repository-relative config path. Absent in version 1 locks. */
  appIds?: AppIds;
  /** Repository-relative paths of the workspace configs setup generated workflows for. */
  workspaces?: string[];
};

/**
 * List the workflows of one target: its own, then its cleanup workflow when it records one.
 * @param target - Lock target
 * @returns The target's workflows
 */
export function targetWorkflows(target: LockTarget): ManagedWorkflow[] {
  return target.cleanup ? [target, target.cleanup] : [target];
}

/**
 * List every workflow the lock records: each target's workflows, then the autofix workflow.
 * @param lock - Lock file
 * @returns The recorded workflows
 */
export function managedWorkflows(lock: LockFile): ManagedWorkflow[] {
  const targets = lock.targets.flatMap(targetWorkflows);
  return lock.autofix ? [...targets, lock.autofix] : targets;
}

export type JobEnvironment = {
  job: "deploy" | "plan" | "migrationTest";
  environment: string;
  /** `<kind> <workspaceName>`, followed by ` (plan)` or ` (migration test)` for those jobs. */
  label: string;
};

/**
 * List the GitHub Environments the jobs of a target run in: its own environment, then the split
 * plan environment and the dedicated migration test environment when it has them.
 * @param target - Lock target
 * @returns The target's job environments
 */
export function targetJobEnvironments(target: LockTarget): JobEnvironment[] {
  const label = `${target.kind} ${target.workspaceName}`;
  const { environment, migrationTest, migrationTestEnvironment } = target.inputs;
  const jobs: JobEnvironment[] = [{ job: "deploy", environment, label }];
  const planEnvironment = target.kind === "branch" ? planEnvironmentOf(target.inputs) : undefined;
  if (planEnvironment !== undefined) {
    jobs.push({ job: "plan", environment: planEnvironment, label: `${label} (plan)` });
  }
  if (target.kind === "branch" && migrationTest && migrationTestEnvironment !== undefined) {
    jobs.push({
      job: "migrationTest",
      environment: migrationTestEnvironment,
      label: `${label} (migration test)`,
    });
  }
  return jobs;
}

/**
 * Describe each job environment of the lock that matches a split plan environment, ignoring case.
 * @param targets - Lock targets
 * @returns One warning per plan environment and other job sharing it
 */
export function planEnvironmentCollisions(targets: readonly LockTarget[]): string[] {
  const jobs = targets.flatMap(targetJobEnvironments);
  return jobs
    .filter(({ job }) => job === "plan")
    .flatMap((plan) =>
      jobs
        .filter(
          (other) =>
            other.job !== "plan" &&
            other.environment.toLowerCase() === plan.environment.toLowerCase(),
        )
        .map(
          (other) =>
            `GitHub Environment "${plan.environment}" is used by both ${plan.label} and ` +
            `${other.label}, so the plan job, which runs pull request code, signs in with the ` +
            `machine user set there for ${other.label}. Give one of them another environment.`,
        ),
    );
}

/**
 * Compute the lock content hash for a rendered workflow file.
 * @param content - File content to hash
 * @returns `sha256:<hex>` digest string
 */
export function hashContent(content: string): string {
  return `sha256:${createHash("sha256").update(content, "utf-8").digest("hex")}`;
}

/**
 * Resolve the absolute lock file path for an output directory.
 * @param outputDir - Repository root where `.github` lives
 * @returns Absolute path to the lock file
 */
function lockPath(outputDir: string): string {
  return path.join(outputDir, LOCK_FILENAME);
}

/**
 * Read and validate the lock file from disk.
 *
 * Returns null when no lock exists. Throws when the lock was written by a
 * newer SDK (forward-compatibility guard).
 * @param outputDir - Repository root where `.github` lives
 * @returns Parsed lock file, or null when absent
 */
export function readLock(outputDir: string): LockFile | null {
  assertSafeLockPath(outputDir);
  const file = lockPath(outputDir);
  if (!fs.existsSync(file)) {
    return null;
  }
  let parsed: LockFile;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf-8")) as LockFile;
  } catch (cause) {
    throw new Error(
      `${LOCK_FILENAME} is not valid JSON. The lock file is machine-owned; ` +
        "restore it from git (git checkout -- .github/tailor.lock) and re-run setup.",
      { cause },
    );
  }
  if (typeof parsed.version !== "number") {
    throw new Error(
      `${LOCK_FILENAME} has no valid 'version' field. The lock file is machine-owned; ` +
        "restore it from git (git checkout -- .github/tailor.lock) and re-run setup.",
    );
  }
  if (parsed.version > LOCK_VERSION) {
    throw new Error(
      `${LOCK_FILENAME} was written by a newer SDK (lock version ${String(parsed.version)}). ` +
        "Update @tailor-platform/sdk and @tailor-platform/sdk-plugin-setup to continue.",
    );
  }
  if (!Array.isArray(parsed.targets)) {
    throw new Error(
      `${LOCK_FILENAME} has no valid 'targets' array. The lock file is machine-owned; ` +
        "restore it from git (git checkout -- .github/tailor.lock) and re-run setup.",
    );
  }
  const removed = parsed.targets.find((t) => {
    const kind: string = t.kind;
    return kind === "coordinate" || kind === "action";
  });
  if (removed) {
    throw new Error(
      `${LOCK_FILENAME} has "${removed.workspaceName}" (${removed.kind}), a target kind that was removed. ` +
        "Delete its generated workflow/action and lock entry, then deploy the apps from one workflow " +
        "with `tailor setup ci branch --dir <a> --dir <b> --name <name>` (or `tag` / `preview`).",
    );
  }
  if (parsed.appIds !== undefined) parseAppIds(parsed.appIds);
  if (parsed.workspaces !== undefined) parseLockWorkspaces(parsed.workspaces);
  return parsed;
}

/**
 * Read the lock, refusing one that records no generated workflow.
 * @param outputDir - Repository root where `.github` lives
 * @returns Parsed lock file with at least one workflow
 */
export function readManagedLock(outputDir: string): LockFile {
  const lock = readLock(outputDir);
  if (!lock || managedWorkflows(lock).length === 0) {
    throw new Error(
      "No managed workflows found (.github/tailor.lock is missing or empty). " +
        "Run `tailor setup ci branch` (or another setup subcommand) first.",
    );
  }
  return lock;
}

/**
 * Write the lock file to disk (2-space JSON, trailing newline).
 * @param outputDir - Repository root where `.github` lives
 * @param lock - Lock file contents to serialize
 */
export function writeLock(outputDir: string, lock: LockFile): void {
  assertSafeLockPath(outputDir);
  const file = lockPath(outputDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(lock, null, 2)}\n`, "utf-8");
}

/**
 * Find a lock target by identity. Targets are identified by (kind,
 * workspaceName); the full trigger/path cross-check is deferred to P2.
 * @param lock - Lock file to search, or null
 * @param kind - Target kind
 * @param workspaceName - Workspace name
 * @returns Matching target, or undefined
 */
export function findTarget(
  lock: LockFile | null,
  kind: TargetKind,
  workspaceName: string,
): LockTarget | undefined {
  return lock?.targets.find((t) => t.kind === kind && t.workspaceName === workspaceName);
}
