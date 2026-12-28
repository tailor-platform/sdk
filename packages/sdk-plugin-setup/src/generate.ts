import * as fs from "node:fs";
import {
  appIdLockKey,
  canPrompt,
  findAppIdLock,
  lockVersionFor,
  logger,
  planAppIds,
  prompt,
  removeAdoptedConfigIds,
  styles,
  TAILOR_LOCK_FILENAME,
  WORKSPACE_NAME_MAX_LENGTH,
  workspaceNameSchema,
  type AppIdMove,
} from "@tailor-platform/sdk/cli";
import * as path from "pathe";
import {
  type ConfigKind,
  defaultLoadConfigId,
  defaultLoadConfigKind,
  defaultLoadConfigName,
  defaultLoadErdNamespaces,
  defaultLoadHasMigrations,
  defaultLoadHasSeeds,
  loadUnlistedMigrationNamespaces,
} from "./config-loaders";
import { detectDefaultBranch, type GitRunner } from "./git";
import {
  findTarget,
  planEnvironmentCollisions,
  readLock,
  targetJobEnvironments,
  targetWorkflows,
  writeLock,
  type LockFile,
  type LockInputs,
  type LockTarget,
  type ManagedWorkflow,
  type TargetKind,
} from "./lock";
import {
  computeManagedHash,
  computeManagedParts,
  currentContentHash,
  describeHandEdit,
  describeReservedId,
  editedPartsOf,
  findReservedIds,
  isManagedHash,
  ManagedMergeError,
  mergeUserContent,
  moveJob,
  userJobsCheckingClosed,
} from "./managed";
import { escapesRoot } from "./repo-path";
import {
  defaultLoadSeedSettings,
  SEED_DATASET_NAME,
  seedDataProblem,
  seedSettingsProblem,
  type SeedSettings,
} from "./seed-settings";
import {
  appSlug,
  isPackageManager,
  LOCKFILES,
  renderBranchWorkflow,
  renderPreviewCleanupWorkflow,
  renderPreviewWorkflow,
  renderTagWorkflow,
  TEMPLATE_VERSION,
  workflowFilePath,
  type PackageManager,
  type PreviewRequirement,
  type RenderApp,
  type RenderBranchParams,
  type RenderMigrationTestParams,
  type RenderResult,
  type RenderSeed,
} from "./templates";

export type SetupOutput = {
  force: boolean;
  outputDir: string;
};

/**
 * What a setup run takes besides its inputs. `.github/tailor.lock` records none of it, so an
 * option `setup update` must reproduce belongs in the inputs types instead.
 */
export type SetupRun = SetupOutput & {
  /** Injectable git runner, for testing. */
  gitRunner?: GitRunner;
  /** Injectable config-name loader, for testing. Defaults to loading the config. */
  loadConfigName?: (configPath: string) => Promise<string | undefined>;
  /** Injectable config-id loader, for testing. Defaults to loading the config. */
  loadConfigId?: (configPath: string) => Promise<string | undefined>;
  /** Injectable config-kind loader, for testing. Defaults to loading the config. */
  loadConfigKind?: (configPath: string) => Promise<ConfigKind>;
  /** Injectable TailorDB namespace loader, for testing. Defaults to loading the config. */
  loadErdNamespaces?: (configPath: string) => Promise<string[]>;
  /** Injectable migration config detector, for testing. Defaults to loading the config. */
  loadHasMigrations?: (configPath: string) => Promise<boolean>;
  /** Injectable seed plugin detector, for testing. Defaults to loading the config. */
  loadHasSeeds?: (configPath: string) => Promise<boolean>;
  /** Injectable seedPlugin settings loader, for testing. Defaults to loading the config. */
  loadSeedSettings?: (configPath: string) => Promise<SeedSettings | null>;
};

type CommonSetupInputs = {
  workspaceName?: string;
  /** App directory, or several deployed together in one multi-config run. */
  dir: string | readonly string[];
  environment?: string;
  /** Package manager the workflow uses; detected from the repository root when omitted. */
  packageManager?: PackageManager;
  /** Seed the workspace after each deploy (`--seed` / `--seed-dataset`). */
  seed?: RenderSeed;
};

export type BranchSetupInputs = CommonSetupInputs & {
  kind: "branch";
  branch?: string;
  /** Extra `paths` filter patterns beyond the app directories. */
  extraPaths?: readonly string[];
  erdPreview: boolean;
  /** Upload the ERD preview the way GitHub Enterprise Server supports; requires `erdPreview`. */
  ghes?: boolean;
  /** Also publish the plan, and the ERD preview when set, to the pull request's Artifacts tab; not with `ghes`. */
  prArtifacts?: boolean;
  /** Publish each app's architecture viewer to the pull request's Artifacts tab; not with `ghes`. */
  architecturePreview?: boolean;
  restrictDispatch?: boolean;
  /** Add the label-triggered `tailordb migration test` job. */
  migrationTest?: boolean;
  /** PR label that triggers the migration test (default `tailor:migration-test`). */
  migrationTestLabel?: string;
  /** Dedicated GitHub Environment holding the migration test's source workspace. */
  migrationTestEnvironment?: string;
  /** Data the migration test runs on (default `clone`). */
  migrationTestData?: "clone" | "seed";
  /** Run the plan job in its own `<environment>-plan` GitHub Environment. */
  splitPlanEnvironment?: boolean;
};

export type TagSetupInputs = CommonSetupInputs & {
  kind: "tag";
  tagPattern: string;
  branch?: string;
  restrictDispatch?: boolean;
};

export type PreviewSetupInputs = CommonSetupInputs & {
  kind: "preview";
  branch?: string;
  /** Extra `paths` filter patterns beyond the app directories. */
  extraPaths?: readonly string[];
  /** Workspace region for preview workspace creation (e.g. `us-west`). */
  region: string;
  /**
   * What a PR must satisfy before its preview deploys: `ready` skips draft PRs and deploys once
   * the draft is ready for review, `label` deploys only PRs labeled `tailor:preview`.
   * Default none: every PR, drafts included.
   */
  require?: PreviewRequirement;
  /** Also publish, to the pull request's Artifacts tab, each successful preview's URLs and applied changes. */
  prArtifacts?: boolean;
};

export type BranchSetupOptions = BranchSetupInputs & SetupRun;

export type SetupTargetOptions = (BranchSetupInputs | TagSetupInputs | PreviewSetupInputs) &
  SetupRun;

async function assertSeedable(
  options: SetupTargetOptions,
  configPath: string,
  multi: boolean,
): Promise<void> {
  const { seed } = options;
  if (!seed) return;
  if (multi) {
    throw new Error(
      "--seed is supported only for a target that deploys one app. " +
        "Seed the workspace of a multi-app target with a step of your own after the deploy.",
    );
  }
  for (const dataset of seed.datasets) {
    if (!SEED_DATASET_NAME.test(dataset)) {
      throw new Error(
        `"${dataset}" is not a valid dataset name. ` +
          "Use letters, digits, `-` and `_`, starting with a letter or digit.",
      );
    }
  }
  const loadSeedSettings = options.loadSeedSettings ?? defaultLoadSeedSettings;
  const problem = seedSettingsProblem(seed.datasets, await loadSeedSettings(configPath));
  if (problem !== undefined) {
    throw new Error(`${problem} Fix seedPlugin, or regenerate the workflow without --seed.`);
  }
}

// The name is used as the plan label, the generated file name, and the default
// GitHub Environment name, so it must stay within the workspace-name charset.
/**
 * Reject workspace names that do not match the Platform naming rules.
 * @param name - Workspace name
 */
export function validateWorkspaceName(name: string): void {
  if (!workspaceNameSchema.safeParse(name).success) {
    throw new Error(
      `Invalid workspace name "${name}". Names must be 3-63 characters of lowercase ` +
        "letters, numbers, and hyphens, and cannot start or end with a hyphen. " +
        "Pass a valid name with --name.",
    );
  }
}

const PREVIEW_PR_INFIX = "-pr-";
const PREVIEW_PR_NUMBER_MAX_DIGITS = 9;
export const PREVIEW_NAME_MAX_LENGTH =
  WORKSPACE_NAME_MAX_LENGTH - PREVIEW_PR_INFIX.length - PREVIEW_PR_NUMBER_MAX_DIGITS;

/**
 * Reject a new preview target whose per-PR workspace names would not fit, and
 * warn when an already generated one is regenerated under such a name.
 * @param obj - Check inputs
 * @param obj.name - Preview name
 * @param obj.file - Repository-relative workflow file path, for the warning
 * @param obj.existing - Whether the lock already records this preview target
 */
function checkPreviewNameLength(obj: { name: string; file: string; existing: boolean }): void {
  const { name, file, existing } = obj;
  if (name.length <= PREVIEW_NAME_MAX_LENGTH) return;
  if (!existing) {
    throw new Error(
      `Preview name "${name}" is ${String(name.length)} characters, but preview names can be ` +
        `at most ${String(PREVIEW_NAME_MAX_LENGTH)} characters so that each pull request's ` +
        `workspace name ("<name>${PREVIEW_PR_INFIX}<number>") fits in ` +
        `${String(WORKSPACE_NAME_MAX_LENGTH)} characters. Pass a shorter name with --name.`,
    );
  }
  const firstFailingPr =
    10 ** Math.max(0, WORKSPACE_NAME_MAX_LENGTH - PREVIEW_PR_INFIX.length - name.length);
  logger.warn(
    `${file}: preview name "${name}" is longer than ${String(PREVIEW_NAME_MAX_LENGTH)} ` +
      `characters, so preview deploys fail from pull request #${String(firstFailingPr)}.`,
  );
}

// The values below are embedded into workflow YAML. Restrict them to
// characters that are safe inside a double-quoted YAML scalar (and cannot
// smuggle a ${{ }} expression into the generated file).
const BRANCH_RE = /^[A-Za-z0-9._/-]+$/;
const TAG_PATTERN_RE = /^[A-Za-z0-9._/*?![\]-]+$/;

function validateBranch(branch: string): void {
  if (!BRANCH_RE.test(branch)) {
    throw new Error(
      `Invalid branch name "${branch}". Only letters, numbers, ".", "_", "/", and "-" are supported here.`,
    );
  }
}

function validateTagPattern(pattern: string): void {
  if (!TAG_PATTERN_RE.test(pattern)) {
    throw new Error(
      `Invalid tag pattern "${pattern}". Only letters, numbers, ".", "_", "/", "-", and the glob characters "*?![]" are supported.`,
    );
  }
}

// The environment name is embedded into workflow YAML as a plain scalar.
const ENVIRONMENT_RE = /^[A-Za-z0-9._/-]+$/;

/**
 * Reject GitHub Environment names that cannot be embedded as-is in generated files.
 * @param environment - GitHub Environment name
 */
export function validateEnvironment(environment: string): void {
  if (!ENVIRONMENT_RE.test(environment)) {
    throw new Error(
      `Invalid environment name "${environment}". Only letters, numbers, ".", "_", "/", and "-" are supported.`,
    );
  }
}

// The label is embedded in a single-quoted expression and a double-quoted YAML scalar.
const MIGRATION_TEST_LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9 :._/-]*$/;
const DEFAULT_MIGRATION_TEST_LABEL = "tailor:migration-test";

const MIGRATION_TEST_LABEL_MAX_LENGTH = 50;

function validateMigrationTestLabel(label: string): void {
  if (!MIGRATION_TEST_LABEL_RE.test(label) || label.length > MIGRATION_TEST_LABEL_MAX_LENGTH) {
    throw new Error(
      `Invalid --migration-test-label "${label}". Use at most ${String(MIGRATION_TEST_LABEL_MAX_LENGTH)} characters: letters, numbers, spaces, ":", ".", "_", "/", and "-".`,
    );
  }
}

// `--region` is embedded into workflow YAML as a plain scalar.
const REGION_RE = /^[A-Za-z0-9._-]+$/;

function validateRegion(region: string): void {
  if (!REGION_RE.test(region)) {
    throw new Error(
      `Invalid region "${region}". Only letters, numbers, ".", "_", and "-" are supported.`,
    );
  }
}

// `--dir` is embedded into workflow YAML (paths filters / working-directory).
// Restrict it to POSIX path characters so it cannot break the YAML or smuggle
// in a ${{ }} expression. Checked after backslashes are normalized to "/".
const DIR_RE = /^[A-Za-z0-9._/-]+$/;

function validateDir(dir: string): void {
  if (!DIR_RE.test(dir)) {
    throw new Error(
      `Invalid --dir "${dir}". Only letters, numbers, ".", "_", "/", and "-" are supported.`,
    );
  }
}

// `--paths` patterns are embedded one per line into a YAML block scalar that
// GitHub evaluates, so only line breaks and expressions could escape it.
const CONTROL_CHAR_RE = /[\p{Cc}\u2028\u2029]/u;
const UNSUPPORTED_GLOB_RE = /[?+[\]{}()\\]/;

function isSafePathPattern(pattern: string): boolean {
  return (
    pattern.length > 0 &&
    pattern === pattern.trim() &&
    !pattern.includes("${{") &&
    !CONTROL_CHAR_RE.test(pattern)
  );
}

function resolveExtraPaths(options: SetupTargetOptions, dirs: readonly string[]): string[] {
  const extraPaths =
    options.kind === "branch" || options.kind === "preview" ? [...(options.extraPaths ?? [])] : [];
  for (const pattern of extraPaths) {
    if (!isSafePathPattern(pattern)) {
      throw new Error(
        `Invalid --paths ${JSON.stringify(pattern)}. A pattern cannot contain line breaks or ` +
          "control characters, a ${{ }} expression, or leading or trailing whitespace.",
      );
    }
    if (UNSUPPORTED_GLOB_RE.test(pattern)) {
      throw new Error(
        `Invalid --paths ${JSON.stringify(pattern)}. Change detection supports only \`*\`, ` +
          "`**`, and a leading `!`; the characters ? + [ ] { } ( ) and \\ are not supported.",
      );
    }
  }
  if (extraPaths.length > 0 && dirs.includes(".")) {
    throw new Error(
      "--paths has no effect when --dir is the repository root: the workflow already runs on " +
        "every change.",
    );
  }
  return extraPaths;
}

// ERD namespaces are embedded into a GitHub Actions matrix and artifact file
// names. Keep them to path-safe scalar values.
const ERD_NAMESPACE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function validateErdNamespaces(namespaces: readonly string[]): void {
  for (const namespace of namespaces) {
    if (!ERD_NAMESPACE_RE.test(namespace)) {
      throw new Error(
        `TailorDB namespace "${namespace}" cannot be used in --erd-preview. ` +
          "Only letters, numbers, '.', '_', and '-' are supported, and the name must start with a letter or number.",
      );
    }
  }
}

/**
 * Resolve the config file path for the given app directory.
 *
 * `--dir` must stay inside the repository: the value is embedded in workflow
 * `paths:` filters and the config under it may be edited (its id moves into the lock), so
 * absolute paths and `..` traversal are rejected.
 * @param outputDir - Repository root (cwd)
 * @param dir - App directory relative to the repo root
 * @returns Absolute path to tailor.config.ts
 */
export function resolveConfigPath(outputDir: string, dir: string): string {
  const appDir = path.resolve(outputDir, dir);
  const rel = path.relative(outputDir, appDir);
  if (path.isAbsolute(dir) || escapesRoot(rel)) {
    throw new Error(`--dir must be a relative path inside the repository (got "${dir}").`);
  }
  // Also catch symlinked subdirectories that point outside the repository.
  if (fs.existsSync(appDir)) {
    const realAppDir = path.normalize(fs.realpathSync(appDir));
    const realOutputDir = path.normalize(fs.realpathSync(outputDir));
    const realRel = path.relative(realOutputDir, realAppDir);
    if (escapesRoot(realRel)) {
      throw new Error(
        `--dir must resolve to a directory inside the repository (got "${dir}", which links outside it).`,
      );
    }
  }
  const configPath = path.join(appDir, "tailor.config.ts");
  if (!fs.existsSync(configPath)) {
    throw new Error(
      `tailor.config.ts not found at ${configPath}. ` +
        "Run this from your SDK project root, or pass the app directory with --dir.",
    );
  }
  return configPath;
}

type Resolved = {
  kind: TargetKind;
  workspaceName: string;
  render: RenderResult;
  inputs: LockInputs;
  file: string;
  /** For `preview` kind: the workflow that deletes the workspace of a closed pull request. */
  cleanup?: { file: string; render: RenderResult };
  configPaths: string[];
  /** The config, when it is a `defineWorkspace()` or `defineApp()` config, which is the only one. */
  workspaceConfigPath?: string;
};

/**
 * Normalize a `--dir` value before any filesystem use and before embedding it into workflow
 * YAML (paths filters / working-directory): POSIX separators, no duplicate slashes, and no
 * leading "./" or trailing "/", so "./apps/backend/" becomes "apps/backend".
 * @param dir - App directory as given
 * @returns The normalized directory, or "." for the repository root
 */
export function normalizeDir(dir: string): string {
  const normalized =
    path.normalize(dir.replaceAll("\\", "/")).replace(/^\.\//, "").replace(/\/$/, "") || ".";
  validateDir(normalized);
  return normalized;
}

function assertDistinctConfigs(dirs: readonly string[], configPaths: readonly string[]): void {
  const byRealPath = new Map<string, string>();
  for (const [index, configPath] of configPaths.entries()) {
    const dir = dirs[index] ?? configPath;
    const realPath = fs.realpathSync(configPath);
    const other = byRealPath.get(realPath);
    if (other !== undefined) {
      throw new Error(
        `--dir "${other}" and "${dir}" are the same app: both reach the same tailor.config.ts ` +
          "through a symbolic link. Pass each app directory once.",
      );
    }
    byRealPath.set(realPath, dir);
  }
}

type RootManifest = {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  packageManager?: unknown;
  devEngines?: { packageManager?: unknown };
};

function readRootManifest(outputDir: string): RootManifest | undefined {
  const manifestPath = path.join(outputDir, "package.json");
  if (!fs.existsSync(manifestPath)) return undefined;
  try {
    return JSON.parse(fs.readFileSync(manifestPath, "utf-8")) as RootManifest;
  } catch (cause) {
    throw new Error("package.json at the repository root is not valid JSON. Fix it and re-run.", {
      cause,
    });
  }
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function devEnginePackageManagerNames(value: unknown): string[] {
  return [value].flat().flatMap((entry) => {
    const name =
      typeof entry === "object" && entry !== null && "name" in entry
        ? nonEmptyString(entry.name)
        : undefined;
    return name === undefined ? [] : [name];
  });
}

/**
 * Detect the package manager from the lockfile at the repository root, or else
 * from the `packageManager` or `devEngines.packageManager` field of its package.json.
 * @param outputDir - Repository root
 * @returns Detected package manager, or undefined when neither names a supported one
 */
export function detectPackageManager(outputDir: string): PackageManager | undefined {
  const lockfile = LOCKFILES.find(([file]) => fs.existsSync(path.join(outputDir, file)));
  if (lockfile) return lockfile[1];
  const manifest = readRootManifest(outputDir);
  const fromField = nonEmptyString(nonEmptyString(manifest?.packageManager)?.split("@")[0]);
  const fromDevEngines = devEnginePackageManagerNames(manifest?.devEngines?.packageManager);
  if (fromField !== undefined && fromDevEngines.length > 0 && !fromDevEngines.includes(fromField)) {
    throw new Error(
      `package.json at the repository root declares ${fromField} in packageManager but ` +
        `${fromDevEngines.join(" or ")} in devEngines.packageManager. Make them name the same ` +
        "package manager, or pass --package-manager to `tailor setup ci`.",
    );
  }
  const declared = fromField ?? fromDevEngines.find(isPackageManager);
  return isPackageManager(declared) ? declared : undefined;
}

/**
 * Take the package manager given with `--package-manager`, or detect it from the repository root.
 * @param outputDir - Repository root
 * @param packageManager - Package manager given with `--package-manager`, if any
 * @returns The package manager the workflow uses
 */
export function resolvePackageManager(
  outputDir: string,
  packageManager: PackageManager | undefined,
): PackageManager {
  const resolved = packageManager ?? detectPackageManager(outputDir);
  if (resolved === undefined) {
    throw new Error(
      "Could not detect the package manager: the repository root has no lockfile " +
        `(${LOCKFILES.map(([file]) => file).join(", ")}), and its package.json declares no ` +
        "supported one in packageManager or devEngines.packageManager. Commit the lockfile at " +
        "the repository root, where the generated workflow installs dependencies, or declare " +
        "packageManager in package.json. To generate the workflow before the lockfile exists, " +
        "pass --package-manager to `tailor setup ci`.",
    );
  }
  return resolved;
}

function rootDeclaresSdk(outputDir: string): boolean {
  const manifest = readRootManifest(outputDir);
  if (manifest === undefined) return false;
  return [manifest.dependencies, manifest.devDependencies].some(
    (deps) => deps !== undefined && Object.hasOwn(deps, "@tailor-platform/sdk"),
  );
}

function assertMultiDirTarget(options: SetupTargetOptions, dirs: readonly string[]): void {
  if (options.workspaceName === undefined) {
    throw new Error(
      "--name is required when --dir is given more than once: it names the workflow, its " +
        "file, and the default GitHub Environment, which no single config's name can do.",
    );
  }
  if (!rootDeclaresSdk(options.outputDir)) {
    throw new Error(
      "Add @tailor-platform/sdk to the dependencies of package.json at the repository root. " +
        "With more than one --dir, the workflow plans and deploys every app from the " +
        "repository root, so the tailor CLI must resolve there.",
    );
  }
  assertDistinctAppSlugs(dirs);
}

/**
 * Reject app directories whose per-app step ids would collide.
 * @param dirs - Normalized app directories
 */
export function assertDistinctAppSlugs(dirs: readonly string[]): void {
  const bySlug = new Map<string, string>();
  for (const dir of dirs) {
    const other = bySlug.get(appSlug(dir));
    if (other !== undefined) {
      throw new Error(
        `--dir "${other}" and "${dir}" map to the same step id suffix "${appSlug(dir)}". ` +
          "Pass each app directory once, under distinct names.",
      );
    }
    bySlug.set(appSlug(dir), dir);
  }
}

function resolveMigrationTest(
  options: BranchSetupOptions,
  detected: { multi: boolean; hasMigrations: boolean },
): RenderMigrationTestParams | undefined {
  const { migrationTestLabel, migrationTestEnvironment, migrationTestData } = options;
  if (!options.migrationTest) {
    if (
      migrationTestLabel !== undefined ||
      migrationTestEnvironment !== undefined ||
      migrationTestData !== undefined
    ) {
      throw new Error(
        "--migration-test-label, --migration-test-environment, and --migration-test-data " +
          "require --migration-test.",
      );
    }
    return undefined;
  }
  if (detected.multi) {
    throw new Error(
      "--migration-test is not supported with several --dir values. " +
        "Generate the target for a single app directory.",
    );
  }
  if (!detected.hasMigrations) {
    throw new Error(
      "--migration-test requires TailorDB migrations, but tailor.config.ts has no namespace with a migrations directory.",
    );
  }
  const label = migrationTestLabel ?? DEFAULT_MIGRATION_TEST_LABEL;
  validateMigrationTestLabel(label);
  if (migrationTestEnvironment !== undefined) {
    validateEnvironment(migrationTestEnvironment);
  }
  const data = migrationTestData ?? "clone";
  if (data !== "clone" && data !== "seed") {
    throw new Error(`Invalid --migration-test-data "${String(data)}". Use "clone" or "seed".`);
  }
  return { label, data, environment: migrationTestEnvironment };
}

async function assertMigrationTestSeedable(
  options: BranchSetupOptions,
  configPath: string,
): Promise<void> {
  const loadSeedSettings = options.loadSeedSettings ?? defaultLoadSeedSettings;
  const problem = seedDataProblem("--migration-test-data seed", await loadSeedSettings(configPath));
  if (problem !== undefined) throw new Error(problem);
}

/**
 * Find the `defineWorkspace()` or `defineApp()` config among the configs, which deploys the whole
 * workspace and so must be the only one.
 * @param options - Setup options
 * @param dirs - App directories
 * @param configPaths - Config path of each app directory
 * @returns The workspace config's path, or undefined when every config is a `defineConfig()` one
 */
async function findWorkspaceConfig(
  options: SetupTargetOptions,
  dirs: readonly string[],
  configPaths: readonly string[],
): Promise<string | undefined> {
  const loadKind = options.loadConfigKind ?? defaultLoadConfigKind;
  const kinds = await Promise.all(configPaths.map(loadKind));
  const index = kinds.indexOf("workspace");
  if (index === -1) return undefined;
  if (configPaths.length > 1) {
    throw new Error(
      `${dirs[index] ?? "."}/tailor.config.ts is a defineWorkspace() or defineApp() config, which ` +
        "deploys the whole workspace, so its directory must be the only --dir.",
    );
  }
  return configPaths[index];
}

/**
 * Reject the options whose jobs cannot run for a workspace config.
 * @param options - Setup options
 * @param configPath - Absolute path to the workspace config
 */
async function assertWorkspaceConfigOptions(
  options: SetupTargetOptions,
  configPath: string,
): Promise<void> {
  if (options.kind !== "branch") return;
  for (const [given, option] of [
    [options.erdPreview, "--erd-preview"],
    [options.architecturePreview, "--architecture-preview"],
  ] as const) {
    if (given) {
      throw new Error(`A defineWorkspace() or defineApp() config does not support ${option} yet.`);
    }
  }
  if (!options.migrationTest || options.migrationTestData === "seed") return;
  // Keep in step with migrationTestCloneApplication() in @tailor-platform/sdk, which this plugin cannot import.
  const applications = Object.entries(await loadUnlistedMigrationNamespaces(configPath));
  const [only] = applications;
  if (only === undefined || applications.length > 1) {
    throw new Error(
      "The --migration-test job copies the data of one application, but the workspace config deploys " +
        `${String(applications.length)} applications. Pass --migration-test-data seed, or generate the target without --migration-test.`,
    );
  }
  const [name, unlisted] = only;
  if (unlisted.length > 0) {
    throw new Error(
      `The --migration-test job copies the data of application ${name}, which does not list ` +
        `${unlisted.join(", ")}. Pass --migration-test-data seed, or generate the target without --migration-test.`,
    );
  }
}

function assertBranchPreviewFlags(options: SetupTargetOptions): void {
  if (options.kind !== "branch") return;
  const { erdPreview, ghes, prArtifacts, architecturePreview } = options;
  // Reject the --ghes conflicts first: adding --erd-preview cannot resolve them.
  if (prArtifacts && ghes) {
    throw new Error(
      "--pr-artifacts cannot be used with --ghes: pull request artifacts are available on GitHub.com only.",
    );
  }
  if (architecturePreview && ghes) {
    throw new Error(
      "--architecture-preview cannot be used with --ghes: pull request artifacts are available on GitHub.com only.",
    );
  }
  if (ghes && !erdPreview) {
    throw new Error(
      "--ghes has no effect without --erd-preview: it only changes how the ERD preview uploads its viewers.",
    );
  }
}

/** What a target of any kind derives from its options before its workflow is rendered. */
type TargetBase = {
  dirs: readonly string[];
  /** Whether several apps are deployed together. */
  multi: boolean;
  configPath: string;
  configPaths: readonly string[];
  extraPaths: string[];
  /** Render parameters every kind takes. */
  common: Pick<
    RenderBranchParams,
    "workspaceName" | "workingDirectory" | "environment" | "packageManager" | "seed"
  >;
};

/** The part of a target that depends on its kind. */
type KindTarget = {
  render: RenderResult;
  cleanup?: Resolved["cleanup"];
  inputs: Partial<LockInputs>;
};

type DetectedChecks = {
  /** Each app with its own checks, when several are deployed together. */
  apps?: RenderApp[];
  migrationDriftCheck: boolean;
  seedValidate: boolean;
};

async function detectChecks(options: SetupRun, base: TargetBase): Promise<DetectedChecks> {
  const loadHasMigrations = options.loadHasMigrations ?? defaultLoadHasMigrations;
  const loadHasSeeds = options.loadHasSeeds ?? defaultLoadHasSeeds;
  const detect = async (configPath: string) => ({
    migrationDriftCheck: await loadHasMigrations(configPath),
    seedValidate: await loadHasSeeds(configPath),
  });
  if (!base.multi) return await detect(base.configPath);
  const apps = await Promise.all(
    base.dirs.map(async (dir, index) => ({
      dir,
      ...(await detect(base.configPaths[index] ?? dir)),
    })),
  );
  return { apps, migrationDriftCheck: false, seedValidate: false };
}

function lockChecks(
  checks: DetectedChecks,
): Pick<LockInputs, "apps" | "migrationDriftCheck" | "seedValidate"> {
  return checks.apps ? { apps: checks.apps } : checks;
}

type OwnedErdNamespaces = {
  namespaces: string[];
  /** Namespaces by app directory, when several apps are deployed together. */
  byApp: ReadonlyMap<string, string[]>;
};

async function loadOwnedErdNamespaces(
  options: BranchSetupOptions,
  base: TargetBase,
): Promise<OwnedErdNamespaces> {
  const loadErdNamespaces = options.loadErdNamespaces ?? defaultLoadErdNamespaces;
  const byApp = new Map<string, string[]>();
  let namespaces: string[];
  if (base.multi) {
    const owners = new Map<string, string>();
    for (const [index, appDir] of base.dirs.entries()) {
      const owned = await loadErdNamespaces(base.configPaths[index] ?? appDir);
      for (const namespace of owned) {
        const owner = owners.get(namespace);
        if (owner !== undefined) {
          throw new Error(
            `TailorDB namespace "${namespace}" is owned by both "${owner}" and "${appDir}". ` +
              "A namespace is unique within a workspace: keep it in one app and reference it " +
              "from the other with external: true.",
          );
        }
        owners.set(namespace, appDir);
      }
      byApp.set(appDir, owned);
    }
    namespaces = [...owners.keys()];
  } else {
    namespaces = await loadErdNamespaces(base.configPath);
  }
  if (namespaces.length === 0) {
    throw new Error(
      "No TailorDB namespaces found for --erd-preview. Define owned db namespaces in tailor.config.ts.",
    );
  }
  validateErdNamespaces(namespaces);
  return { namespaces, byApp };
}

async function resolveBranchTarget(
  options: BranchSetupOptions,
  base: TargetBase,
): Promise<KindTarget> {
  const { environment, workspaceName } = base.common;
  const erd = options.erdPreview ? await loadOwnedErdNamespaces(options, base) : undefined;
  const branch =
    options.branch ?? detectDefaultBranch(options.outputDir, options.gitRunner, "--target");
  validateBranch(branch);
  const checks = await detectChecks(options, base);
  const migrationTest = resolveMigrationTest(options, {
    multi: base.multi,
    hasMigrations: checks.migrationDriftCheck,
  });
  if (migrationTest?.data === "seed") await assertMigrationTestSeedable(options, base.configPath);
  if (
    options.splitPlanEnvironment &&
    migrationTest &&
    (migrationTest.environment ?? environment).toLowerCase() === environment.toLowerCase()
  ) {
    logger.warn(
      `${workflowFilePath("branch", workspaceName)}: the migration test job, which runs pull ` +
        `request code, stays in the deploy environment "${environment}" under ` +
        "--split-plan-environment. Re-run `tailor setup ci branch` with " +
        "--migration-test-environment set to an environment of its own.",
    );
  }
  return {
    render: renderBranchWorkflow({
      ...base.common,
      ...checks,
      branch,
      extraPaths: base.extraPaths,
      erdPreview: erd ? { namespaces: erd.namespaces } : null,
      ghes: options.ghes ?? false,
      prArtifacts: options.prArtifacts,
      architecturePreview: options.architecturePreview,
      migrationTest,
      restrictDispatch: options.restrictDispatch ?? false,
      splitPlanEnvironment: options.splitPlanEnvironment ?? false,
    }),
    inputs: {
      ...lockChecks(checks),
      ...(erd &&
        checks.apps && {
          apps: checks.apps.map((app) => ({
            ...app,
            erdNamespaces: erd.byApp.get(app.dir) ?? [],
          })),
        }),
      branch,
      branchAutoDetected: options.branch === undefined,
      erdPreview: options.erdPreview,
      erdNamespaces: erd?.namespaces,
      ghes: options.ghes || undefined,
      prArtifacts: options.prArtifacts || undefined,
      architecturePreview: options.architecturePreview || undefined,
      migrationTest: migrationTest ? true : undefined,
      migrationTestLabel: migrationTest?.label,
      migrationTestEnvironment: migrationTest?.environment,
      migrationTestData: migrationTest?.data === "seed" ? "seed" : undefined,
      splitPlanEnvironment: options.splitPlanEnvironment || undefined,
      restrictDispatch: options.restrictDispatch ?? false,
    },
  };
}

async function resolveTagTarget(
  options: TagSetupInputs & SetupRun,
  base: TargetBase,
): Promise<KindTarget> {
  const { branch, tagPattern, restrictDispatch = false } = options;
  validateTagPattern(tagPattern);
  if (branch !== undefined) validateBranch(branch);
  const checks = await detectChecks(options, base);
  return {
    render: renderTagWorkflow({
      ...base.common,
      ...checks,
      tagPattern,
      branch,
      restrictDispatch,
    }),
    inputs: { ...lockChecks(checks), branch: branch ?? null, tagPattern, restrictDispatch },
  };
}

function resolvePreviewTarget(
  options: PreviewSetupInputs & SetupRun,
  base: TargetBase,
): KindTarget {
  const { region, require, prArtifacts } = options;
  const branch = options.branch ?? detectDefaultBranch(options.outputDir, options.gitRunner);
  validateBranch(branch);
  validateRegion(region);
  const apps = base.multi ? base.dirs.map((dir) => ({ dir })) : undefined;
  return {
    render: renderPreviewWorkflow({
      ...base.common,
      branch,
      apps,
      extraPaths: base.extraPaths,
      region,
      require,
      prArtifacts,
    }),
    cleanup: {
      file: workflowFilePath("preview-cleanup", base.common.workspaceName),
      render: renderPreviewCleanupWorkflow({ ...base.common, branch, apps, prArtifacts }),
    },
    inputs: {
      branch,
      branchAutoDetected: options.branch === undefined,
      region,
      require: require ?? null,
      prArtifacts: prArtifacts || undefined,
      apps,
    },
  };
}

async function resolveKindTarget(
  options: SetupTargetOptions,
  base: TargetBase,
): Promise<KindTarget> {
  switch (options.kind) {
    case "branch":
      return await resolveBranchTarget(options, base);
    case "tag":
      return await resolveTagTarget(options, base);
    case "preview":
      return resolvePreviewTarget(options, base);
  }
}

/**
 * Resolve all derived values and render the workflow content.
 * @param options - Setup options
 * @returns Resolved target metadata and rendered content
 */
async function resolve(options: SetupTargetOptions): Promise<Resolved> {
  const dirs = (typeof options.dir === "string" ? [options.dir] : options.dir).map(normalizeDir);
  const multi = dirs.length > 1;
  if (multi) assertMultiDirTarget(options, dirs);
  const dir = multi ? "." : (dirs[0] ?? ".");
  const extraPaths = resolveExtraPaths(options, dirs);
  assertBranchPreviewFlags(options);

  const configPaths = dirs.map((d) => resolveConfigPath(options.outputDir, d));
  if (multi) assertDistinctConfigs(dirs, configPaths);
  const configPath = configPaths[0] ?? resolveConfigPath(options.outputDir, dir);
  const workspaceConfigPath = await findWorkspaceConfig(options, dirs, configPaths);
  if (workspaceConfigPath !== undefined) {
    await assertWorkspaceConfigOptions(options, workspaceConfigPath);
  }
  await assertSeedable(options, configPath, multi);

  const packageManager = resolvePackageManager(options.outputDir, options.packageManager);

  const loadName = options.loadConfigName ?? defaultLoadConfigName;
  const workspaceName = options.workspaceName ?? (await loadName(configPath));
  if (!workspaceName) {
    throw new Error(
      workspaceConfigPath === undefined
        ? "Could not determine the workspace name. Pass --name, or set 'name' in tailor.config.ts."
        : "Could not determine the workspace name. Pass --name: a defineWorkspace() config names no workspace.",
    );
  }
  validateWorkspaceName(workspaceName);

  // The env-scoped TAILOR_PLATFORM_WORKSPACE_ID variable is only readable by a
  // job that declares `environment:`, so every plan/deploy job sets one. When
  // --environment is omitted it defaults to the workspace name.
  const environment = options.environment ?? workspaceName;
  validateEnvironment(environment);

  const { render, cleanup, inputs } = await resolveKindTarget(options, {
    dirs,
    multi,
    configPath,
    configPaths,
    extraPaths,
    common: {
      workspaceName,
      workingDirectory: dir !== "." ? dir : undefined,
      environment,
      packageManager,
      seed: options.seed,
    },
  });
  // Every key in the order the lock file writes them, which the kind's own inputs keep.
  const lockInputs = {
    branch: null,
    branchAutoDetected: undefined,
    tagPattern: null,
    environment,
    dir,
    packageManager,
    packageManagerAutoDetected: options.packageManager === undefined,
    region: undefined,
    require: undefined,
    erdPreview: false,
    erdNamespaces: undefined,
    ghes: undefined,
    prArtifacts: undefined,
    architecturePreview: undefined,
    migrationTest: undefined,
    migrationTestLabel: undefined,
    migrationTestEnvironment: undefined,
    migrationTestData: undefined,
    splitPlanEnvironment: undefined,
    apps: undefined,
    paths: extraPaths.length > 0 ? extraPaths : undefined,
    migrationDriftCheck: undefined,
    seedValidate: undefined,
    restrictDispatch: undefined,
    seed: options.seed ? { datasets: [...options.seed.datasets] } : undefined,
  } satisfies Record<Exclude<keyof LockInputs, "requirePreviewLabel">, unknown>;

  return {
    kind: options.kind,
    workspaceName,
    render,
    inputs: { ...lockInputs, ...inputs },
    file: workflowFilePath(options.kind, workspaceName),
    cleanup,
    configPaths,
    workspaceConfigPath,
  };
}

export type Decision =
  | { action: "create" }
  | { action: "restore" }
  | { action: "adopt" }
  | { action: "regenerate"; force: boolean }
  | { action: "conflict"; reason: string };

/**
 * Decide how to reconcile a target with the on-disk file and lock state.
 * @param obj - Decision inputs
 * @param obj.existing - The matching lock target, if any
 * @param obj.fileExists - Whether the workflow file is present on disk
 * @param obj.currentContent - On-disk content when present
 * @param obj.force - Whether --force was passed
 * @returns The reconciliation action
 */
export function decideAction(obj: {
  existing: ManagedWorkflow | undefined;
  fileExists: boolean;
  currentContent: string | null;
  force: boolean;
}): Decision {
  const { existing, fileExists, currentContent, force } = obj;

  if (!existing) {
    if (!fileExists) return { action: "create" };
    if (force) return { action: "adopt" };
    return {
      action: "conflict",
      reason:
        "An unmanaged workflow file already exists at this path. " +
        "Delete it, or pass --force to bring it under SDK management (this overwrites it).",
    };
  }

  if (!fileExists || currentContent === null) return { action: "restore" };
  const currentHash = currentContentHash(existing, currentContent);
  if (currentHash === null) {
    if (force) return { action: "adopt" };
    return {
      action: "conflict",
      reason:
        "This file is not valid YAML. Fix it, or re-run with --force to replace it with a fresh copy.",
    };
  }
  const [reservedId] = findReservedIds(currentContent, existing.generatedIds);
  if (reservedId !== undefined) {
    return { action: "conflict", reason: describeReservedId(reservedId) };
  }
  if (currentHash === existing.contentHash) return { action: "regenerate", force };
  if (force) return { action: "regenerate", force: true };
  return {
    action: "conflict",
    reason: isManagedHash(existing.contentHash)
      ? `${describeHandEdit("this file", editedPartsOf(existing, currentContent))} ` +
        "Revert those edits, or re-run with --force to reset them (your own jobs and steps are kept)."
      : "This file was generated by an older setup version, which compares the whole file, and " +
        "was edited since. Re-run with --force once to reset only the SDK-managed parts (your " +
        "own jobs and steps are kept).",
  };
}

/**
 * Compute the content to write for a target: the fresh render, with the
 * user-owned parts of the current file carried over when it is managed.
 * @param obj - Reconciliation inputs
 * @param obj.file - Repository-relative file path, for error messages
 * @param obj.decision - Reconciliation action from {@link decideAction}
 * @param obj.existing - The matching lock target, if any
 * @param obj.currentContent - On-disk content when present
 * @param obj.render - Fresh template render
 * @returns Content to write and the lock hash for it
 */
export function reconcileContent(obj: {
  file: string;
  decision: Decision;
  existing: ManagedWorkflow | undefined;
  currentContent: string | null;
  render: RenderResult;
}): { content: string; contentHash: string; managedHashes: Record<string, string> } {
  const { file, decision, existing, currentContent, render } = obj;
  const contentHash = computeManagedHash(render.content, render.generatedIds);
  const managedHashes = computeManagedParts(render.content, render.generatedIds);
  if (decision.action !== "regenerate" || !existing || currentContent === null) {
    return { content: render.content, contentHash, managedHashes };
  }
  const merged = mergeInFile(file, () =>
    mergeUserContent({
      current: currentContent,
      rendered: render.content,
      previousIds: existing.generatedIds,
      renderedIds: render.generatedIds,
      force: decision.force,
    }),
  );
  if (merged.dropped.length > 0) {
    logger.warn(
      `${file}: dropped your steps ${merged.dropped.join(", ")} because the SDK no longer ` +
        "generates the job that contained them.",
    );
  }
  return { content: merged.content, contentHash, managedHashes };
}

function mergeInFile<T>(file: string, merge: () => T): T {
  try {
    return merge();
  } catch (error) {
    if (error instanceof ManagedMergeError) {
      throw new Error(`${file}: ${error.message}`, { cause: error });
    }
    throw error;
  }
}

/**
 * Guard against two targets of different kinds colliding on the same file path.
 * @param obj - Conflict inputs
 * @param obj.lock - Existing lock file, or null
 * @param obj.kind - Target kind being generated
 * @param obj.workspaceName - Workspace name being generated
 * @param obj.files - File paths the target generates
 */
function assertNoKindCollision(obj: {
  lock: LockFile | null;
  kind: TargetKind;
  workspaceName: string;
  files: readonly string[];
}): void {
  const { lock, kind, workspaceName, files } = obj;
  for (const target of lock?.targets ?? []) {
    if (target.kind === kind && target.workspaceName === workspaceName) continue;
    const file = targetWorkflows(target)
      .map((workflow) => workflow.file)
      .find((owned) => files.includes(owned));
    if (file !== undefined) {
      throw new Error(
        `A ${target.kind} target already owns ${file}, which conflicts with this ${kind} target. ` +
          "Pass a different name with --name to generate a separate workflow.",
      );
    }
  }
  const autofixFile = lock?.autofix?.file;
  if (autofixFile !== undefined && files.includes(autofixFile)) {
    throw new Error(
      `The autofix workflow already owns ${autofixFile}, which conflicts with this ${kind} target. ` +
        "Pass a different name with --name to generate a separate workflow.",
    );
  }
}

/**
 * Report a workflow file written as `decision` decided.
 * @param decision - Reconciliation action the file was written under
 * @param file - Repository-relative file path
 */
export function logWritten(decision: Decision, file: string): void {
  if (decision.action === "restore") {
    logger.success(`Regenerated ${styles.path(file)} (was missing on disk)`);
  } else if (decision.action === "regenerate" || decision.action === "adopt") {
    logger.success(`Regenerated ${styles.path(file)}`);
  } else {
    logger.success(`Generated ${styles.path(file)}`);
  }
}

function printEnvironmentStep(environments: readonly string[]): void {
  const names = environments.map((environment) => `"${environment}"`).join(" and ");
  const flags = environments.map((environment) => `--environment ${environment}`).join(" ");
  logger.log(
    `1. Set the secrets and variables the ${names} ` +
      `${environments.length === 1 ? "environment needs" : "environments need"}. ` +
      "This lists them and where each value comes from (drop --environment to list every " +
      "environment in .github/tailor.lock):",
  );
  logger.log(`   tailor setup ci env ${flags}                       # gh commands`);
  logger.log(`   tailor setup ci env ${flags} --format terraform    # or Terraform`);
  logger.log(`   tailor setup ci env ${flags} --check               # then what is still missing`);
}

export type SetupTargetResult = {
  kind: TargetKind;
  /** Repository-relative path of the generated workflow. */
  file: string;
  /** GitHub Environments used by the generated target's jobs. */
  environments: readonly string[];
  /** Whether the app id was moved out of tailor.config.ts. */
  configEdited: boolean;
};

/**
 * Print next-step guidance after generating a deploy target.
 * @param result - What {@link setupTarget} generated
 */
export function printTargetNextSteps(result: SetupTargetResult): void {
  const { environments, configEdited } = result;

  logger.newline();
  logger.info("Next steps:");
  logger.newline();
  printEnvironmentStep(environments);

  logger.newline();
  logger.log("2. Commit the generated files:");
  logger.log("   - .github/workflows/tailor-*.yml");
  logger.log("   - .github/tailor.lock");
  if (configEdited) {
    logger.log(`   - tailor.config.ts (app id moved to ${TAILOR_LOCK_FILENAME})`);
  }
}

type PlannedFile = {
  file: string;
  existing: ManagedWorkflow | undefined;
  currentContent: string | null;
  decision: Decision;
  render: RenderResult;
  /** The workflow a job of this file moved out of, when it did. */
  movedFrom?: string;
};

const PREVIEW_CLEANUP_JOB = "tailor-preview-cleanup";

/**
 * Plan a preview target whose preview workflow still holds the cleanup job, as generated before
 * that job moved into its own workflow: the job moves into the cleanup workflow, so the steps
 * and settings of yours in it go along instead of being dropped.
 * @param obj - Plans to adjust
 * @param obj.existing - The preview target's lock entry, if any
 * @param obj.main - Plan of the preview workflow
 * @param obj.cleanup - Plan of the cleanup workflow
 * @param obj.force - Whether --force was passed
 * @returns The plans to reconcile
 */
function withMovedCleanupJob(obj: {
  existing: LockTarget | undefined;
  main: PlannedFile;
  cleanup: PlannedFile;
  force: boolean;
}): { main: PlannedFile; cleanup: PlannedFile } {
  const { existing, main, cleanup, force } = obj;
  if (
    !existing ||
    existing.cleanup ||
    !existing.generatedIds.includes(PREVIEW_CLEANUP_JOB) ||
    main.decision.action !== "regenerate" ||
    main.currentContent === null
  ) {
    return { main, cleanup };
  }
  const from = main.currentContent;
  const moved = mergeInFile(main.file, () =>
    moveJob({
      from,
      into: cleanup.render.content,
      jobId: PREVIEW_CLEANUP_JOB,
      topLevelKeys: ["env", "defaults", "concurrency"],
    }),
  );
  if (!moved) return { main, cleanup };
  const movedIds = existing.generatedIds.filter(
    (id) => id === PREVIEW_CLEANUP_JOB || id.startsWith(`${PREVIEW_CLEANUP_JOB}/`),
  );
  return {
    main: { ...main, currentContent: moved.from },
    cleanup: {
      ...cleanup,
      existing: {
        file: cleanup.file,
        templateVersion: existing.templateVersion,
        generatedIds: movedIds,
        contentHash: computeManagedHash(moved.into, movedIds),
      },
      currentContent: moved.into,
      decision: { action: "regenerate", force },
      movedFrom: main.file,
    },
  };
}

function planFile(obj: {
  outputDir: string;
  file: string;
  existing: ManagedWorkflow | undefined;
  render: RenderResult;
  force: boolean;
}): PlannedFile {
  const { file, existing, render, force } = obj;
  const absFile = path.join(obj.outputDir, file);
  const fileExists = fs.existsSync(absFile);
  const currentContent = fileExists ? fs.readFileSync(absFile, "utf-8") : null;
  const decision = decideAction({ existing, fileExists, currentContent, force });
  if (decision.action === "conflict") {
    throw new Error(`${file}: ${decision.reason}`);
  }
  return { file, existing, currentContent, decision, render };
}

async function confirmAppIdMove(move: AppIdMove): Promise<boolean> {
  const { from, to } = move;
  logger.warn(
    `${TAILOR_LOCK_FILENAME} records an app id for ${from}, which no longer exists, ` +
      `and ${to} has none.`,
  );
  return prompt.confirm({
    message: `Was ${from} moved to ${to}? Yes keeps its app id; no assigns a fresh one.`,
    default: false,
  });
}

/**
 * Generate a deploy target workflow and reconcile it with the lock file.
 * @param options - Setup options
 * @returns What was generated, for {@link printTargetNextSteps}
 */
export async function setupTarget(options: SetupTargetOptions): Promise<SetupTargetResult> {
  const resolved = await resolve(options);

  const lock = readLock(options.outputDir);

  assertNoKindCollision({
    lock,
    kind: resolved.kind,
    workspaceName: resolved.workspaceName,
    files: resolved.cleanup ? [resolved.file, resolved.cleanup.file] : [resolved.file],
  });

  const existing = findTarget(lock, resolved.kind, resolved.workspaceName);
  if (resolved.kind === "preview") {
    checkPreviewNameLength({
      name: resolved.workspaceName,
      file: resolved.file,
      existing: existing !== undefined,
    });
  }
  const { outputDir, force } = options;
  let mainPlan = planFile({
    outputDir,
    file: resolved.file,
    existing,
    render: resolved.render,
    force,
  });
  let cleanupPlan =
    resolved.cleanup &&
    planFile({ outputDir, ...resolved.cleanup, existing: existing?.cleanup, force });
  if (cleanupPlan) {
    ({ main: mainPlan, cleanup: cleanupPlan } = withMovedCleanupJob({
      existing,
      main: mainPlan,
      cleanup: cleanupPlan,
      force,
    }));
  }

  // deploy resolves the app id against the nearest lock above the config, so
  // a lock between the config and this directory would take precedence over
  // the one written here.
  for (const configPath of resolved.configPaths) {
    const nearestLock = findAppIdLock(configPath);
    if (
      nearestLock !== null &&
      path.normalize(nearestLock.root) !== path.normalize(options.outputDir)
    ) {
      throw new Error(
        `${path.relative(options.outputDir, path.join(nearestLock.root, TAILOR_LOCK_FILENAME))} ` +
          "already governs the app id of this config. Run setup from that directory, or remove " +
          "that lock file if it is a leftover.",
      );
    }
  }

  // Planned before any file is written, so an app id conflict leaves the
  // workflow, the lock, and tailor.config.ts untouched.
  const loadConfigId = options.loadConfigId ?? defaultLoadConfigId;
  const appIdPlan = await planAppIds({
    lock: { root: options.outputDir, appIds: lock?.appIds ?? {} },
    entries: await Promise.all(
      resolved.configPaths
        .filter((configPath) => configPath !== resolved.workspaceConfigPath)
        .map(async (configPath) => ({
          configPath,
          configId: await loadConfigId(configPath),
        })),
    ),
    mode: "write",
    confirmMove: canPrompt() ? confirmAppIdMove : undefined,
  });
  for (const { key, id, movedFrom } of appIdPlan.recorded) {
    logger.info(
      movedFrom === undefined
        ? `Generated app id for ${key}: ${id}`
        : `Keeping the app id of ${movedFrom} for ${key}: ${id}`,
    );
  }
  const workspaces = [
    ...new Set([
      ...(lock?.workspaces ?? []),
      ...(resolved.workspaceConfigPath === undefined
        ? []
        : [appIdLockKey(options.outputDir, resolved.workspaceConfigPath)]),
    ]),
  ].toSorted();

  const main = { ...mainPlan, ...reconcileContent(mainPlan) };
  const cleanup = cleanupPlan && { ...cleanupPlan, ...reconcileContent(cleanupPlan) };
  const written = cleanup ? [main, cleanup] : [main];
  for (const { file, content } of written) {
    const absFile = path.join(outputDir, file);
    fs.mkdirSync(path.dirname(absFile), { recursive: true });
    fs.writeFileSync(absFile, content, "utf-8");
  }

  const newTarget: LockTarget = {
    kind: resolved.kind,
    workspaceName: resolved.workspaceName,
    file: resolved.file,
    templateVersion: TEMPLATE_VERSION,
    inputs: resolved.inputs,
    generatedIds: main.render.generatedIds,
    contentHash: main.contentHash,
    managedHashes: main.managedHashes,
    ...(cleanup && {
      cleanup: {
        file: cleanup.file,
        templateVersion: TEMPLATE_VERSION,
        generatedIds: cleanup.render.generatedIds,
        contentHash: cleanup.contentHash,
        managedHashes: cleanup.managedHashes,
      },
    }),
  };

  // Replace in place to keep the lock diff minimal when re-running setup for
  // one of several targets.
  const targets = [...(lock?.targets ?? [])];
  const index = targets.findIndex(
    (t) => t.kind === newTarget.kind && t.workspaceName === newTarget.workspaceName,
  );
  if (index === -1) {
    targets.push(newTarget);
  } else {
    targets[index] = newTarget;
  }
  writeLock(options.outputDir, {
    ...lock,
    version: lockVersionFor({ workspaces }),
    targets,
    appIds: appIdPlan.appIds,
    ...(workspaces.length > 0 ? { workspaces } : {}),
  });
  const { configEdited, movedToLock } = await removeAdoptedConfigIds(appIdPlan);
  for (const key of movedToLock) {
    logger.info(`Moved the app id of ${key} from the config into ${TAILOR_LOCK_FILENAME}.`);
  }
  const knownCollisions = new Set(planEnvironmentCollisions(lock?.targets ?? []));

  for (const { decision, file, movedFrom } of written) {
    if (movedFrom === undefined) {
      logWritten(decision, file);
    } else {
      logger.success(
        `Generated ${styles.path(file)} with the ${PREVIEW_CLEANUP_JOB} job moved from ${styles.path(movedFrom)}`,
      );
    }
  }
  if (cleanup) {
    for (const jobId of userJobsCheckingClosed(main.content)) {
      logger.warn(
        `${main.file}: your job "${jobId}" checks for a closed pull request, which no longer ` +
          `starts this workflow. Move it into ${cleanup.file}.`,
      );
    }
  }
  for (const collision of planEnvironmentCollisions(targets)) {
    if (!knownCollisions.has(collision)) logger.warn(collision);
  }

  const environments = new Map<string, string>();
  for (const { environment } of targetJobEnvironments(newTarget)) {
    const key = environment.toLowerCase();
    if (!environments.has(key)) environments.set(key, environment);
  }

  return {
    kind: resolved.kind,
    file: resolved.file,
    environments: [...environments.values()],
    configEdited,
  };
}
