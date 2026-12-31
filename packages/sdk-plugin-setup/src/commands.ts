import {
  arg,
  confirmationArgs,
  defineAppCommand,
  defineCommand,
  logBetaWarning,
} from "@tailor-platform/sdk/cli";
import { z } from "zod";
import { printAutofixNextSteps, setupAutofix } from "./autofix";
import { checkGitHub } from "./check";
import { setupDelete } from "./delete";
import { setupEnv } from "./env";
import { checkEnv } from "./env-check";
import { PREVIEW_NAME_MAX_LENGTH, printTargetNextSteps, setupTarget } from "./generate";
import { setupRenovate } from "./renovate";
import {
  AUTOFIX_CODEMODS,
  AUTOFIX_PROVIDERS,
  COPILOT_AUTHS,
  PACKAGE_MANAGERS,
  PREVIEW_REQUIREMENTS,
} from "./templates";
import { setupUpdate } from "./update";

const seedArgs = {
  seed: arg(z.boolean().default(false), {
    description:
      "Seed the workspace after each deploy with `tailor seed apply` (--upsert for branch and tag, --truncate for preview). Needs seedPlugin with machineUserName",
  }),
  "seed-dataset": arg(z.array(z.string().min(1)).default([]), {
    description:
      "Seed dataset to apply on top of the base seed data (repeatable, applied in order); implies --seed",
  }),
};

function seedOption(args: { seed: boolean; "seed-dataset": string[] }) {
  return args.seed || args["seed-dataset"].length > 0
    ? { datasets: args["seed-dataset"] }
    : undefined;
}

const checkCommand = defineAppCommand({
  name: "check",
  description: "Audit generated workflows for drift against the current config/repo (read-only).",
  args: z.strictObject({}),
  run: async () => {
    logBetaWarning("setup");
    await checkGitHub({ outputDir: process.cwd() });
  },
});

const envCommand = defineAppCommand({
  name: "env",
  description:
    "Print the secrets and variables each GitHub Environment used by the generated workflows needs, and those the autofix workflow needs on the repository, or check which are registered (read-only).",
  args: z.strictObject({
    format: arg(z.enum(["gh", "terraform"]).default("gh"), {
      description: "Output format: gh CLI commands, or Terraform (integrations/github provider)",
    }),
    environment: arg(z.array(z.string().min(1)).default([]), {
      description: "Only print or check this GitHub Environment. Repeat for several",
    }),
    check: arg(z.boolean().default(false), {
      description:
        "Check with gh which of them are registered in GitHub, and print gh commands for the missing ones and for a machine user client secret to move onto its environment; fails when a required one is missing",
    }),
  }),
  run: (args) => {
    logBetaWarning("setup");
    if (args.check) {
      if (args.format === "terraform") {
        throw new Error(
          "--check cannot be combined with --format terraform: it reads GitHub with gh and prints gh commands for what is missing.",
        );
      }
      checkEnv({ outputDir: process.cwd(), environments: args.environment });
      return;
    }
    setupEnv({ outputDir: process.cwd(), format: args.format, environments: args.environment });
  },
});

const packageManagerArg = arg(z.enum(PACKAGE_MANAGERS).optional(), {
  description: `Package manager the workflow uses: ${new Intl.ListFormat("en", { type: "disjunction" }).format(PACKAGE_MANAGERS)} (defaults to the one the lockfile or package.json at the repository root names)`,
});

const branchCommand = defineAppCommand({
  name: "branch",
  description: "Generate a branch-target deploy workflow (push to branch triggers deploy).",
  args: z.strictObject({
    name: arg(z.string().min(1).optional(), {
      alias: "n",
      description: "Name (defaults to the config 'name')",
    }),
    target: arg(z.string().min(1).optional(), {
      description: "Deploy trigger branch (defaults to the detected default branch)",
    }),
    environment: arg(z.string().min(1).optional(), {
      description:
        "GitHub Environment for the deploy job, and for the plan job unless --split-plan-environment (defaults to the workspace name)",
    }),
    "split-plan-environment": arg(z.boolean().default(false), {
      description:
        "Run the plan job in its own GitHub Environment, named after the deploy environment with -plan appended, so pull requests sign in with that environment's machine user (a viewer role is enough) instead of the deploy one",
    }),
    "package-manager": packageManagerArg,
    "erd-preview": arg(z.boolean().default(false), {
      description: "Add PR ERD viewer artifacts with current/diff previews for TailorDB namespaces",
    }),
    ghes: arg(z.boolean().default(false), {
      description:
        "Upload the ERD preview with upload-artifact v3, which GitHub Enterprise Server supports (requires --erd-preview)",
    }),
    "pr-artifacts": arg(z.boolean().default(false), {
      description:
        "Also publish the plan, and with --erd-preview each ERD viewer and a summary of its changes, to the pull request's Artifacts tab, a GitHub.com preview feature, and keep one plan comment updated in place (not with --ghes)",
    }),
    "architecture-preview": arg(z.boolean().default(false), {
      description:
        "Publish each app's architecture viewer to the pull request's Artifacts tab, a GitHub.com preview feature (requires @tailor-platform/sdk-plugin-architecture in the project, not with --ghes)",
    }),
    "restrict-dispatch": arg(z.boolean().default(false), {
      description:
        "Deploy on manual dispatch only from the target branch; dry runs stay unrestricted",
    }),
    "migration-test": arg(z.boolean().default(false), {
      description:
        "Add a job that runs `tailordb migration test` when a PR gets the migration test label, then removes the label (requires TailorDB migrations)",
    }),
    "migration-test-label": arg(z.string().optional(), {
      description: "PR label that triggers the migration test (defaults to tailor:migration-test)",
    }),
    "migration-test-environment": arg(z.string().min(1).optional(), {
      description:
        "GitHub Environment for the migration test job, holding its own credentials and TAILOR_PLATFORM_MIGRATION_TEST_SOURCE_WORKSPACE_ID (defaults to the deploy environment and its workspace)",
    }),
    "migration-test-data": arg(z.enum(["clone", "seed"]).optional(), {
      description:
        "Data the migration test runs on: a clone of the source workspace's records, or the seed data of seedPlugin (defaults to clone)",
    }),
    paths: arg(z.array(z.string().min(1)).default([]), {
      description:
        "Extra path pattern (repeatable) whose changes also run the generated jobs, besides the app directories. Supports `*`, `**`, and a leading `!` to exclude",
    }),
    dir: arg(z.array(z.string().min(1)).default(["."]), {
      alias: "d",
      description:
        "App directory (for monorepo setups). Repeat to deploy several apps together in one multi-config run; --name is then required",
    }),
    ...seedArgs,
    force: arg(z.boolean().default(false), {
      description:
        "Reset hand edits to SDK-managed parts (your own jobs and steps are kept) / take over unmanaged files",
    }),
  }),
  run: async (args) => {
    logBetaWarning("setup");
    const result = await setupTarget({
      kind: "branch",
      workspaceName: args.name,
      branch: args.target,
      environment: args.environment,
      packageManager: args["package-manager"],
      erdPreview: args["erd-preview"],
      ghes: args.ghes,
      prArtifacts: args["pr-artifacts"],
      architecturePreview: args["architecture-preview"],
      restrictDispatch: args["restrict-dispatch"],
      migrationTest: args["migration-test"],
      migrationTestLabel: args["migration-test-label"],
      migrationTestEnvironment: args["migration-test-environment"],
      migrationTestData: args["migration-test-data"],
      splitPlanEnvironment: args["split-plan-environment"],
      dir: args.dir,
      extraPaths: args.paths,
      seed: seedOption(args),
      force: args.force,
      outputDir: process.cwd(),
    });
    printTargetNextSteps(result);
  },
});

const tagCommand = defineAppCommand({
  name: "tag",
  description: "Generate a tag-target deploy workflow (tag push triggers deploy).",
  args: z.strictObject({
    name: arg(z.string().min(1).optional(), {
      alias: "n",
      description: "Name (defaults to the config 'name')",
    }),
    "tag-pattern": arg(z.string().min(1).default("v*"), {
      description: "Tag glob to match (defaults to v*)",
    }),
    branch: arg(z.string().min(1).optional(), {
      description: "Tag-reachability guard branch (no guard when omitted)",
    }),
    "restrict-dispatch": arg(z.boolean().default(false), {
      description:
        "Deploy on manual dispatch only from a tag (reachable from --branch when set); dry runs stay unrestricted",
    }),
    environment: arg(z.string().min(1).optional(), {
      description: "GitHub Environment for the plan/deploy jobs (defaults to the workspace name)",
    }),
    "package-manager": packageManagerArg,
    dir: arg(z.array(z.string().min(1)).default(["."]), {
      alias: "d",
      description:
        "App directory (for monorepo setups). Repeat to deploy several apps together in one multi-config run; --name is then required",
    }),
    ...seedArgs,
    force: arg(z.boolean().default(false), {
      description:
        "Reset hand edits to SDK-managed parts (your own jobs and steps are kept) / take over unmanaged files",
    }),
  }),
  run: async (args) => {
    logBetaWarning("setup");
    const result = await setupTarget({
      kind: "tag",
      workspaceName: args.name,
      tagPattern: args["tag-pattern"],
      branch: args.branch,
      restrictDispatch: args["restrict-dispatch"],
      environment: args.environment,
      packageManager: args["package-manager"],
      dir: args.dir,
      seed: seedOption(args),
      force: args.force,
      outputDir: process.cwd(),
    });
    printTargetNextSteps(result);
  },
});

const previewCommand = defineAppCommand({
  name: "preview",
  description:
    "Generate preview workflows: PR open/sync deploys to a per-PR workspace, and closing the PR deletes it.",
  args: z.strictObject({
    name: arg(z.string().min(1).optional(), {
      alias: "n",
      description: `Name (defaults to the config 'name'); at most ${String(PREVIEW_NAME_MAX_LENGTH)} characters`,
    }),
    branch: arg(z.string().min(1).optional(), {
      description: "Branch to filter PRs by (defaults to the detected default branch)",
    }),
    region: arg(z.string().min(1), {
      description: "Workspace region for preview workspace creation (e.g. us-west). Required.",
    }),
    require: arg(z.enum(PREVIEW_REQUIREMENTS).optional(), {
      description:
        "What a PR must satisfy before its preview deploys: `ready` skips draft PRs and deploys when the PR is marked ready for review, `label` deploys only PRs labeled `tailor:preview`. By default every PR, drafts included, gets a preview.",
    }),
    environment: arg(z.string().min(1).optional(), {
      description: "GitHub Environment for the preview jobs (defaults to the workspace name)",
    }),
    "pr-artifacts": arg(z.boolean().default(false), {
      description:
        "Also publish, to the pull request's Artifacts tab, a GitHub.com preview feature, the URLs of each successful preview and the changes its deploy applied, and update the preview comment in place",
    }),
    "package-manager": packageManagerArg,
    paths: arg(z.array(z.string().min(1)).default([]), {
      description:
        "Extra path pattern (repeatable) whose changes also run the generated jobs, besides the app directories. Supports `*`, `**`, and a leading `!` to exclude",
    }),
    dir: arg(z.array(z.string().min(1)).default(["."]), {
      alias: "d",
      description:
        "App directory (for monorepo setups). Repeat to deploy several apps together in one multi-config run; --name is then required",
    }),
    ...seedArgs,
    force: arg(z.boolean().default(false), {
      description:
        "Reset hand edits to SDK-managed parts (your own jobs and steps are kept) / take over unmanaged files",
    }),
  }),
  run: async (args) => {
    logBetaWarning("setup");
    const result = await setupTarget({
      kind: "preview",
      workspaceName: args.name,
      branch: args.branch,
      region: args.region,
      require: args.require,
      prArtifacts: args["pr-artifacts"],
      environment: args.environment,
      packageManager: args["package-manager"],
      dir: args.dir,
      extraPaths: args.paths,
      seed: seedOption(args),
      force: args.force,
      outputDir: process.cwd(),
    });
    printTargetNextSteps(result);
  },
});

const autofixCommand = defineAppCommand({
  name: "autofix",
  description:
    "Generate a workflow that runs `tailor generate` on each pull request and commits what it changes to the pull request branch, and with --codemod checks or applies the codemods of an SDK upgrade.",
  args: z.strictObject({
    provider: arg(z.enum(AUTOFIX_PROVIDERS).default("github-token"), {
      description:
        "What commits the changes: `github-token` (the workflow token; GitHub holds the checks of the fix commit until someone with write access approves them), `github-app` (a GitHub App token, which runs the checks without approval), `autofix-ci` (the autofix.ci GitHub App), or `securefix` (a securefix server repository)",
    }),
    "securefix-server-repository": arg(z.string().min(1).optional(), {
      description:
        "Name of the repository, under the same owner, that runs the securefix server workflow (required with --provider securefix)",
    }),
    codemod: arg(z.enum(AUTOFIX_CODEMODS).optional(), {
      description:
        "What to do when a pull request upgrades @tailor-platform/sdk: `warn` (annotate what the upgrade's codemods would change), `error` (fail the check on it), `deterministic` (commit what the codemods rewrite and warn about what they leave for review), or `copilot`, `claude`, or `codex` (as `deterministic`, then have that AI coding agent finish what the codemods leave for review). Without it, the workflow runs no codemod",
    }),
    "copilot-auth": arg(z.enum(COPILOT_AUTHS).optional(), {
      description:
        "How the `copilot` agent authenticates (only with --codemod copilot): `pat` (default; a fine-grained personal access token with the Copilot Requests permission, in the TAILOR_AUTOFIX_COPILOT_TOKEN repository secret) or `github-token` (the workflow token, which needs Copilot CLI billed to the organization)",
    }),
    dir: arg(z.array(z.string().min(1)).default(["."]), {
      alias: "d",
      description:
        "App directory to run `tailor generate` in (for monorepo setups). Repeat for several apps",
    }),
    "package-manager": packageManagerArg,
    force: arg(z.boolean().default(false), {
      description:
        "Reset hand edits to SDK-managed parts (your own jobs and steps are kept) / take over an unmanaged file",
    }),
  }),
  run: async (args) => {
    logBetaWarning("setup");
    const result = await setupAutofix({
      provider: args.provider,
      securefixServerRepository: args["securefix-server-repository"],
      codemod: args.codemod,
      copilotAuth: args["copilot-auth"],
      dir: args.dir,
      packageManager: args["package-manager"],
      force: args.force,
      outputDir: process.cwd(),
    });
    printAutofixNextSteps(result);
  },
});

const updateCommand = defineAppCommand({
  name: "update",
  description:
    "Regenerate every workflow in .github/tailor.lock with the flags it was generated with.",
  args: z.strictObject({
    force: arg(z.boolean().default(false), {
      description:
        "Reset hand edits to SDK-managed parts of every workflow (your own jobs and steps are kept)",
    }),
  }),
  run: async (args) => {
    logBetaWarning("setup");
    await setupUpdate({ force: args.force, outputDir: process.cwd() });
  },
});

const DEPS_PROVIDERS = ["renovate"] as const;

const depsProviders: Record<
  (typeof DEPS_PROVIDERS)[number],
  (options: { outputDir: string }) => Promise<void>
> = {
  renovate: setupRenovate,
};

const depsCommand = defineAppCommand({
  name: "deps",
  description: "Generate a dependency update config for Tailor dependency and workflow updates.",
  args: z.strictObject({
    provider: arg(z.enum(DEPS_PROVIDERS).default("renovate"), {
      description: "Dependency update provider to configure",
    }),
  }),
  run: async (args) => {
    logBetaWarning("setup");
    await depsProviders[args.provider]({ outputDir: process.cwd() });
  },
});

const deleteCommand = defineAppCommand({
  name: "delete",
  description:
    "Delete managed workflow file(s) and their .github/tailor.lock entries. Either workflow of a preview target deletes both.",
  args: z.strictObject({
    ...confirmationArgs,
    files: arg(z.string().array().min(1), {
      positional: true,
      description: "Workflow file(s) to delete, as generated under .github/workflows",
    }),
  }),
  run: async (args) => {
    logBetaWarning("setup");
    await setupDelete({ files: args.files, yes: args.yes, outputDir: process.cwd() });
  },
});

const ciCommand = defineCommand({
  name: "ci",
  description:
    "Generate a GitHub Actions deploy or autofix workflow, tracked in .github/tailor.lock and drift-checked by `setup check`, and list the GitHub settings it needs.",
  subCommands: {
    branch: branchCommand,
    tag: tagCommand,
    preview: previewCommand,
    autofix: autofixCommand,
    env: envCommand,
  },
});

export const setupSubCommands = {
  // GitHub Actions generators: tracked in .github/tailor.lock and drift-checked by `setup check`.
  ci: ciCommand,
  // Standalone generator: writes a user-owned file, not tracked in the lock.
  deps: depsCommand,
  // Cross-cutting operations over lock-tracked files.
  check: checkCommand,
  update: updateCommand,
  delete: deleteCommand,
};
