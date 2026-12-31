---
description: "Generate GitHub Actions deploy workflows, a workflow that commits generated files to pull requests, and Renovate configuration for your app with tailor setup, including approval gates, secrets, monorepos, and rollback."
---

# GitHub Actions Integration (Beta)

`tailor setup` generates GitHub repository automation for your Tailor Platform
application, including deploy workflows, a workflow that commits generated
files to pull requests, and Renovate configuration.

> **Beta:** This command is under active development. CLI flags, the generated
> workflow, and the `.github/tailor.lock` schema may change before general
> availability.

## Installation

The `setup` commands are provided by the `@tailor-platform/sdk-plugin-setup` CLI
plugin. Install it next to the SDK:

```bash
npm install -D @tailor-platform/sdk-plugin-setup
```

The Tailor CLI discovers the plugin automatically from `node_modules/.bin` (or
your `PATH`). Run `tailor plugin list` to confirm it resolves.

## Quick start

Run the command from the root of your SDK project (where `tailor.config.ts`
lives):

```bash
# Branch target: deploy to stg on every push to main
tailor setup ci branch --name my-app-stg

# Tag target: deploy to production when a tag is pushed, with an approval gate
tailor setup ci tag --name my-app-prod \
  --branch main --environment production
```

After running the command, follow the **Next steps** printed to the terminal:
run `tailor setup ci env` to get the commands that set the secrets and
variables each GitHub Environment needs, and `tailor setup ci env --check` to
confirm none is missing (see
[Setting secrets and variables](#setting-secrets-and-variables)), then commit
the generated files.

The generated workflow deploys to whichever workspace its
`TAILOR_PLATFORM_WORKSPACE_ID` Environment variable points at — it never
creates or renames a workspace. Provision the workspace and set that variable
before the first deploy (see [Targeting a workspace](#targeting-a-workspace)).

## Targets

A _target_ is one workflow file that handles one deployment destination.
Run `setup` once per target.

### Branch target (recommended for staging)

The branch target fires on pull requests and pushes to the branch you specify
(defaulting to the repository's default branch when `--target` is
omitted):

```bash
tailor setup ci branch --name my-app-stg
# Equivalent to:
tailor setup ci branch --name my-app-stg --target main
```

What it does:

- On **pull request**: runs `generate`, checks that generated files are
  committed (`generate-check`), and posts a deployment plan as a PR comment.
  (The plan and deploy jobs are independent; pull requests run plan only.)
- On **push to the branch**: deploys. The deploy action runs `generate` and
  applies the config; it does not re-run the PR plan.
- On **`workflow_dispatch`** with `dry-run: true`: runs plan only (useful for
  rollback verification — see [Rollback](#rollback)). With `dry-run: false`
  (default) it deploys the selected branch, like a push. Pass
  `--restrict-dispatch` to deploy only the target branch this way (see
  [Restricting manual deploys](#restricting-manual-deploys)).

Fork pull requests cannot read repository secrets. For forks, the plan step is
automatically skipped; `generate-check` and other non-secret checks still run.

#### ERD preview artifacts

Pass `--erd-preview` on a branch target to add TailorDB ERD preview artifacts
to pull requests:

```bash
tailor setup ci branch --name my-app-stg --erd-preview
```

The generated workflow runs `tailor tailordb erd`, which is provided by the
`@tailor-platform/sdk-plugin-tailordb-erd` CLI plugin — install it as a
dev-dependency in your project:

```bash
npm install -D @tailor-platform/sdk-plugin-tailordb-erd
```

The generated workflow builds one self-contained ERD viewer HTML file for each
owned TailorDB namespace in `tailor.config.ts`. The viewer compares the pull
request merge result with the base branch, can switch between the current schema
and highlighted diff, uploads the HTML files as unarchived Actions artifacts,
and upserts a PR comment with artifact links. On GitHub Enterprise Server, also
pass `--ghes` (see [GitHub Enterprise Server](#github-enterprise-server)).

ERD preview does not use Tailor Platform credentials. Fork pull requests still
build artifacts, but the comment step is skipped because fork tokens cannot
write PR comments.

`--erd-preview` is only available for branch targets. The namespace list is
recorded in `.github/tailor.lock`; the pull request workflow compares the head
and base lock files so newly added or removed namespaces can still produce
all-added or all-removed viewer artifacts. Re-run `setup ci branch` after adding or
removing TailorDB namespaces. `setup check` reports drift when the recorded ERD
preview namespaces no longer match the current config.

#### Publishing to the pull request's Artifacts tab

Pass `--pr-artifacts` to also publish the whole plan to the pull request's
**Artifacts** tab, and with `--erd-preview`, each ERD viewer and a Markdown
summary of its changes:

```bash
tailor setup ci branch --name my-app-stg --erd-preview --pr-artifacts
```

The plan job publishes the plan as `plan <workspace>`, and the plan comment
links it below the plan, which the comment still cuts short when it is long.
With `--pr-artifacts`, the plan job keeps one plan comment and updates it each
time it plans, instead of hiding the previous comment and posting a new one.
When a check before the plan fails, the comment keeps the previous plan.

With `--erd-preview`, the ERD preview job also uploads each namespace's changes
as a `<namespace>-diff.json` Actions artifact. The comment job publishes the
viewers and summaries as `erd-viewer <workspace> <namespace>` and
`erd-summary <workspace> <namespace>`, and the ERD comment links them beside
each viewer artifact.

Each push that runs the plan or the ERD preview publishes new versions for the
head commit, and the tab marks those of earlier commits as outdated. A link in
the comment opens the newest version.
`setup update` keeps `--pr-artifacts`; pass it again whenever you re-run
`setup ci branch`, or the workflow stops publishing.

[Pull request artifacts](https://docs.github.com/en/pull-requests/reference/pull-request-artifacts)
are a GitHub.com feature in public preview, so the workflow keeps the Actions
artifacts and the comments:

- Only people who enabled **Pull Request Artifacts** under **Feature preview**
  in their GitHub account see the tab.
- GitHub Enterprise Server does not have it, so leave out `--pr-artifacts`
  there. `setup ci branch` rejects it together with `--ghes`, but cannot tell a
  server's repository without `--ghes`: each plan then logs a warning that
  nothing was published.
- Fork pull requests publish nothing, as their token cannot write to the pull
  request.
- GitHub shows an HTML artifact as source until you select **Preview**, or turn
  on **Show preview by default**. The viewer loads nothing over the network.
  With an older `@tailor-platform/sdk-plugin-tailordb-erd`, the preview shows
  the viewer without its diagram: update the plugin.
- When publishing fails, for example while the service is unavailable, the job
  logs a warning instead of failing, and the comment leaves out the link or
  names what was not published.
- On a self-hosted runner, publishing needs `gh` and jq 1.6 or later on `PATH`,
  and the ERD comment job also needs `timeout` (GNU coreutils).

#### Architecture preview on the pull request's Artifacts tab

Pass `--architecture-preview` on a branch target to publish each app's
architecture viewer, with its Architecture and Data flow views, to the pull
request's **Artifacts** tab:

```bash
tailor setup ci branch --name my-app-stg --architecture-preview
```

The generated workflow runs `tailor architecture export --html`, which is
provided by the `@tailor-platform/sdk-plugin-architecture` CLI plugin — install
it as a dev-dependency in your project; without it, the export job fails:

```bash
npm install -D @tailor-platform/sdk-plugin-architecture
```

The export job builds the viewer from the pull request merged into its base
branch and hands it to the publish job as an Actions artifact kept for one day.
The publish job publishes it as `architecture <workspace>`, or, when
[several apps deploy together](#deploying-several-apps-together), one viewer
per app as `architecture <app> <workspace>`, where `<app>` names the app
directory, such as `apps-erp` for `--dir apps/erp`.
Each push that runs the export publishes new versions for the head commit.
No PR comment links the viewers: outside the **Artifacts** tab, only the
workflow run's Actions artifact holds them, for one day. `setup update` keeps
`--architecture-preview`; pass it again whenever you re-run `setup ci branch`,
or the workflow stops publishing.

The notes on [pull request artifacts](#publishing-to-the-pull-requests-artifacts-tab)
above apply here too: the tab needs the feature preview, `--architecture-preview`
cannot be combined with `--ghes`, fork pull requests skip the export and
publish nothing, a failed publish logs a warning instead of failing the job, and
on a self-hosted runner the publish job needs `gh`, `timeout` (GNU coreutils),
and jq 1.6 or later. With an older
`@tailor-platform/sdk-plugin-architecture`, the preview does not draw the
viewer: update the plugin.

#### Migration test on a labeled pull request

Pass `--migration-test` on a branch target to add a job that runs
[`tailor tailordb migration test`](./cli/tailordb.md) against a pull request on
demand. It is opt-in and requires a config with TailorDB migrations.

```bash
tailor setup ci branch --name my-app-stg --migration-test
```

The job runs only when someone adds the `tailor:migration-test` label to a pull
request from the same repository (change the label with
`--migration-test-label`). It runs the pending migrations in a temporary
workspace created next to the source workspace, writes the `--json` result to
the job summary, and removes the label as its last step, whether the test
succeeded, failed, or was cancelled while running. To run it again, add the label
again. If a run is cancelled before the job starts (for example, a reviewer
rejects the environment's approval), the label stays on the pull request: remove
it and add it again.
Anyone who can label pull requests in your repository can start the job, and
each run creates and deletes a workspace. Runs for one pull request never
cancel each other.

The generated workflow also lists `labeled` in its `pull_request` types. The
plan, ERD preview, and architecture preview jobs skip label events, so adding
an unrelated label does not re-run them.

Runs started by a label report their result job as `tailor-result (<name>) [label]`
instead of `tailor-result (<name>)`. A label event therefore never replaces the
result of the check you require for branch protection. The migration test result
appears only under the `[label]` name, so it does not block merging through the
check you require.

By default, the job clones the source workspace's TailorDB records and passes
`--clone-timeout 30m`, which bounds only the wait for the data clone. If the clone takes longer, the command
fails with the clone's operation ID in the error and removes its temporary
workspace, while the clone itself keeps running on the platform.

Pass `--migration-test-data seed` to run the job on your seed data instead. Use it
when a clone cannot run (see [Clone mode](./services/tailordb/migration-testing.md#clone-mode)):

- The source workspace has a table with the `sdk-keep` label that the migration
  history does not have, such as one [handed over to another tool](./services/tailordb/migration-operations.md#handing-a-table-over-to-another-tool).
  From then on, every run on cloned data stops with `MIGRATION_TEST_CLONE_UNSUPPORTED`.
- A [`defineWorkspace()` config](./workspace.md) (Beta) deploys several
  applications, or its application does not list every TailorDB namespace with
  migrations.

The job then loads the JSONL files under `<distPath>/data` of `seedPlugin`. Setup
stops unless the config uses `seedPlugin` with `distPath` and that directory
exists, so run `tailor generate` first. It writes empty files: add rows for the
tables your migrations change, and commit the files. On tables without rows, a
migration that would fail on real records still passes (see
[Seed mode](./services/tailordb/migration-testing.md#seed-mode)).

To switch a job you already generated, re-run `tailor setup ci branch` with
`--migration-test-data seed` and every option you passed before except
`--force`. An option you leave out goes back to its default: without
`--migration-test-environment`, for example, the job starts from the deploy
workspace. Pass `--migration-test-data seed` on later runs too.
`tailor setup update` keeps the options.

The migration test step is limited to 50 minutes and the job to 60, so the label
is still removed when the step times out. A step that is stopped at its limit
(or a job cancelled at the job limit) gives the command no chance to clean up:
delete the leftover temporary workspace with `tailor workspace delete`.

#### Choosing the source workspace

`migration test` reads the source workspace (it is not modified), builds a
temporary workspace from it in the same organization and folder, and deletes
that workspace afterwards. Because the machine user creates and deletes that
workspace, it needs an editor or admin role on the organization or folder that
holds the source workspace; a viewer role is not enough. A clone also needs the
same role on the source side, and copies TailorDB records only: IdP users and
file blobs are not copied.

Two setups are supported:

- **Source is the deploy workspace (default).** The job uses the same GitHub
  Environment as the deploy job, so it reads the same
  `TAILOR_PLATFORM_WORKSPACE_ID` variable and machine-user secrets. Nothing
  extra to configure. If that workspace holds too little data to be a useful
  test, point the job at one that holds enough with the next setup, or run it on
  seed data with `--migration-test-data seed`.
- **Source is a different workspace, such as production.** Pass
  `--migration-test-environment <env>`. The job then uses that GitHub
  Environment and reads the source workspace from its
  `TAILOR_PLATFORM_MIGRATION_TEST_SOURCE_WORKSPACE_ID` variable, together with the
  machine-user secrets set on that same environment. Give this environment a
  machine user whose role you are willing to hold on the source workspace's
  organization or folder, since it needs the editor-or-admin role described
  above. Pending migrations run from the source workspace's migration number up
  to the latest, so a source that is behind the deploy target replays more
  migrations, which is closer to what a production deploy will do.

A job can declare only one GitHub Environment, and a repository secret or
variable is read from that environment, which is why a different source needs its
own environment. `tailor setup ci env` prints what each environment needs,
including the dedicated one. Keep the dedicated environment separate from your
production deploy environment: a pull request job runs on the pull request merge
ref (`refs/pull/<number>/merge`), so if an environment restricts which branches
may deploy or requires reviewers, check how that affects the pull request job
before pointing the migration test at it. A required-reviewers rule makes the
job wait for approval before it can read the environment's secrets. The job runs
the pull request's own code with that environment's credentials, so add one when
the source workspace holds production data.

Fork pull requests cannot read secrets, so the job is skipped for them.
`--migration-test` is not available together with several `--dir` values.

#### Running the plan job in its own environment

The plan job runs on pull requests, and a pull request from a branch of the same
repository can change the workflow it runs, so its code can read every secret
and variable of the environment the plan job enters. When plan and deploy share
one environment, that includes the deploy machine user. Pass
`--split-plan-environment` on a branch target to run the plan job in an
environment of its own:

```bash
tailor setup ci branch --name my-app-stg --split-plan-environment
```

The plan job then enters an environment named after the deploy environment with
`-plan` appended (`my-app-stg-plan` here). The deploy job, and the migration test job unless you
pass `--migration-test-environment`, stay in the deploy environment. Set these
on the plan environment:

- `TAILOR_PLATFORM_MACHINE_USER_CLIENT_ID` and
  `TAILOR_PLATFORM_MACHINE_USER_CLIENT_SECRET` of a machine user of its own. The
  plan only reads, so a viewer role on the organization or folder that holds the
  workspace is enough. Set them on the plan environment itself: otherwise the job
  reads the ones set on the repository or organization, and
  `tailor setup ci env --check` reports them as missing.
- `TAILOR_PLATFORM_WORKSPACE_ID`, the same workspace the deploy environment
  deploys to.

Keep the deploy machine user off the plan environment. `tailor setup ci env`
lists what each of the two environments needs.

The flag alone does not keep the deploy credentials from a pull request, which
can point the plan job back at the deploy environment. Under **Settings →
Environments**, limit the deploy environment's **Deployment branches and tags**
to the target branch, so that GitHub refuses a pull request job in it. With that
limit in place:

- The migration test job also runs on pull requests, so give it its own
  environment with `--migration-test-environment` (see
  [Choosing the source workspace](#choosing-the-source-workspace)).
- The jobs of a preview target run on pull requests too, so pass
  `setup ci preview` an `--environment` other than the limited one.

`setup update` keeps the flag, but re-running `setup ci branch` does not carry it
over: pass it each time, or the plan job moves back into the deploy environment.

### Tag target (recommended for production)

The tag target fires when a tag matching `--tag-pattern` (default `v*`) is
pushed:

```bash
tailor setup ci tag --name my-app-prod \
  --tag-pattern "v*" --branch main --environment production
```

What it does:

- **`tailor-tag-guard`** (generated when `--branch` is supplied): checks that
  the tagged commit is reachable from `main`. A tag on an unrelated commit is
  silently skipped, not an error.
- **`tailor-plan`**: runs `generate`, `generate-check`, and posts a plan
  summary to the Actions step summary (no PR comment, because there is no PR).
- **`tailor-deploy`**: waits for `tailor-plan`, then deploys. If the target
  environment has required reviewers configured, GitHub requires their approval
  before the deploy job starts.
- On **`workflow_dispatch`**: the `tailor-tag-guard` result is ignored — the
  plan job runs regardless of branch reachability (useful for rolling back to
  any tag). `dry-run: true` stops before the deploy job. With
  `--restrict-dispatch`, the deploy job runs only for a tag that passes the
  guard (see [Restricting manual deploys](#restricting-manual-deploys)).

### Choosing `--branch` for the tag target

The branch each target reads plays a different role, under a different flag:

| Target | Flag       | Role                                                                                           |
| ------ | ---------- | ---------------------------------------------------------------------------------------------- |
| Branch | `--target` | The branch that triggers the workflow (push + PR base). Defaults to the repo's default branch. |
| Tag    | `--branch` | The branch whose history the tag must be reachable from. Omit to disable the guard entirely.   |

The workspace name (`--name`, or the config `name` when omitted) must
be 3–63 characters of lowercase letters, numbers, and hyphens, and cannot start
or end with a hyphen. It is used for the generated file name, the workflow
`name:`, the plan label, and the default GitHub Environment name; it does not
select which workspace gets deployed (see
[Targeting a workspace](#targeting-a-workspace)).

For a preview target, the name can be at most 50 characters: each pull request
gets its own workspace named `<name>-pr-<number>`, which must fit in 63
characters.

### Preview target (per-pull-request workspace)

The preview target deploys each pull request to its own workspace and deletes
that workspace when the pull request is closed:

```bash
tailor setup ci preview --name my-app --region asia-northeast
```

It writes two workflows. `tailor-my-app-preview.yml` deploys the pull request
when it is opened or pushed to, and `tailor-my-app-preview-cleanup.yml` deletes
the workspace when the pull request is closed. The cleanup workflow starts on
`pull_request_target`, which GitHub also triggers for a pull request with merge
conflicts, where workflows on `pull_request` do not start. A
`pull_request_target` workflow can read the repository's secrets whoever opened
the pull request, so GitHub runs it from the default branch: the workflow file
and the code it checks out are the default branch's, never the pull request's.
Therefore:

- The cleanup workflow runs only once it is on the default branch, and it
  installs dependencies and runs `tailor` from the default branch's checkout.
  If the preview target deploys pull requests into another branch
  (`--branch`), commit the cleanup workflow, the lockfile, and the app's
  `tailor.config.ts` to the default branch too.
- If the target's GitHub Environment restricts which branches can deploy,
  allow the default branch: GitHub checks the cleanup job against it, and the
  deploy job against the pull request's merge ref.

When `tailor setup update` regenerates a preview workflow generated before the
cleanup workflow existed, it moves the `tailor-preview-cleanup` job into the
cleanup workflow, together with the steps and settings you added to it, and
copies the top-level `env`, `defaults`, and `concurrency` of the preview
workflow into the cleanup workflow. Your steps then run from the default branch
as described above. A job of yours in the preview workflow that runs when the
pull request is closed no longer runs, because that workflow no longer starts
then; move it into the cleanup workflow. `setup` warns about each job of yours
in the preview workflow whose `if` contains an `== 'closed'` comparison.

#### Pull requests that get a preview

Fork pull requests are skipped, and so are events on a closed pull request,
such as a label added after merging. Every other pull request gets a preview,
draft pull requests included. `--require` narrows that to one of:

- `--require ready` skips draft pull requests. The preview is deployed when the
  draft is marked ready for review.
- `--require label` deploys only pull requests labeled `tailor:preview`. A
  labeled draft deploys too, because the label asks for the preview.

With app directories other than the repository root (`--dir`), a pull request
gets no preview either when none of its changed files counts. A file counts
when it is under an app directory, is the generated workflow file, or matches a
`--paths` pattern, and the last pattern that matches it does not start with `!`
(see
[Running on changes outside the app directories](#running-on-changes-outside-the-app-directories)).

When `tailor setup update` regenerates a preview target generated before
`--require` existed, it reads the target as `--require ready`, or as
`--require label` if it required the label. The first keeps skipping drafts; the
second now also deploys a labeled draft. To deploy drafts as well, run
`tailor setup ci preview` again without `--require`.

#### Publishing the preview to the pull request's Artifacts tab

Pass `--pr-artifacts` to also publish each preview's details to the pull
request's **Artifacts** tab:

```bash
tailor setup ci preview --name my-app --region asia-northeast --pr-artifacts
```

When the deploy job succeeds, it publishes the preview comment's table of URLs
as `preview <preview workspace>`, such as `preview my-app-pr-12`, together with
the changes the deploy applied, and the preview comment links it. With
`--pr-artifacts`, the preview workspace's comment is updated in place after each
deploy and when the pull request closes, instead of hiding the previous comment
and posting a new one. A run that fails before it has a preview workspace posts
its failure in a separate comment. `setup update` keeps `--pr-artifacts`; pass
it again whenever you re-run `setup ci preview`, or the workflow stops
publishing.

The comment loses the link when the pull request closes, or when a later run
fails after it has a preview workspace. A run that fails earlier leaves the
comment and any link in it unchanged. The last published version stays in the
tab, but its URLs stop working once the workspace is deleted.

As with the [branch target](#publishing-to-the-pull-requests-artifacts-tab),
only people who enabled the feature preview see the tab, a self-hosted runner
needs `gh` and jq 1.6 or later, and a failed publish logs a warning instead of
failing the job and leaves the link out of the comment. GitHub Enterprise Server
does not have the tab, and `setup ci preview` cannot tell a server's repository:
leave out `--pr-artifacts` there, or each deploy logs a warning that nothing was
published.

## Committing generated files to pull requests

Each deploy workflow checks that the files `tailor generate` writes, such as
seed data and enum constants, are committed, and fails when they are out of
date. To have CI commit them instead, generate the autofix workflow:

```bash
tailor setup ci autofix                                  # commit with the workflow token
tailor setup ci autofix --provider github-app            # commit with your GitHub App
tailor setup ci autofix --dir apps/erp --dir apps/users  # run tailor generate in each app
```

It writes `.github/workflows/tailor-autofix.yml`, which runs `tailor generate`
on every pull request and, when that changes files, commits them to the pull
request branch as `chore: run tailor generate`. Only the changes
`tailor generate` makes, and with `--codemod deterministic` or an agent value
those of `tailor upgrade` and the agent, are committed: files that earlier
steps leave in the checkout, such as an `.npmrc`, are not. The deploy workflows keep their check,
which fails on the commit that needed the fix and passes on the fix commit.

`--provider` chooses what makes the commit:

| Provider                 | Commits as                                                                        | Checks on the fix commit                                                                      | Setup                                                                                                                                                                                                                                            |
| ------------------------ | --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `github-token` (default) | `github-actions[bot]`, with the workflow token                                    | Wait until someone with write access selects **Approve workflows to run** on the pull request | None                                                                                                                                                                                                                                             |
| `github-app`             | Your GitHub App                                                                   | Run automatically                                                                             | Create a GitHub App with the Contents read and write permission, install it on the repository, and set `TAILOR_AUTOFIX_APP_CLIENT_ID` and `TAILOR_AUTOFIX_APP_PRIVATE_KEY` (see [Setting secrets and variables](#setting-secrets-and-variables)) |
| `autofix-ci`             | The [autofix.ci](https://autofix.ci) GitHub App                                   | Run automatically                                                                             | Install the autofix.ci App on the repository                                                                                                                                                                                                     |
| `securefix`              | Your [securefix](https://github.com/csm-actions/securefix-action) server workflow | Run automatically                                                                             | Set up the securefix server repository and its GitHub Apps, pass the server repository's name with `--securefix-server-repository`, and set the client App's `TAILOR_AUTOFIX_APP_CLIENT_ID` and `TAILOR_AUTOFIX_APP_PRIVATE_KEY`                 |

GitHub does not start workflows on its own for a commit pushed with the workflow
token, so with `github-token` the pull request shows that its workflows are
awaiting approval after each fix commit. Use another provider to have them run
right away.

- **Fork and Dependabot pull requests** get no write token or secrets, so the
  autofix workflow skips them, except with `autofix-ci`, whose App commits to
  fork pull requests. Their authors run `tailor generate` and commit the result
  as before.
- **A branch that moved on:** if someone pushes to the branch while the
  workflow runs, it does not commit; the run for the new commit regenerates the
  files.
- **Output that keeps changing:** if `tailor generate` (or, with
  `--codemod deterministic` or an agent value, `tailor upgrade`) changes files
  again right after the fix commit, the workflow fails instead of committing
  again. Check that
  running it twice in a row changes nothing. With an agent value, the
  `tailor-autofix-comment` job also posts this error as a pull request comment
  on a pull request from this repository (see
  [Handing reviews to an AI coding agent](#handing-reviews-to-an-ai-coding-agent)).
- **Approval rules:** the fix commit becomes the most recent push to the pull
  request, and a bot pushed it. A branch protection rule that requires the most
  recent push to be approved by someone other than its pusher is then satisfied
  by an approval from anyone else, including whoever pushed the commit before
  it.
- **Renovate** stops updating a pull request that has commits from someone
  else. Add the fix commits' author email to `gitIgnoredAuthors` in your
  Renovate configuration, such as
  `41898282+github-actions[bot]@users.noreply.github.com` for `github-token`.
- **Secrets:** with `github-app`, every workflow in the repository can read the
  App's private key, which can write to the repository. Give the App only the
  Contents permission and install it only where it commits. `securefix` keeps
  the key that writes in the server repository instead.
- **Dependabot** stops rebasing a pull request that has commits from someone
  else, which happens when `autofix-ci` commits to one of its pull requests.
- With `autofix-ci` and `securefix`, the workflow is named `autofix.ci` and
  `securefix`, the names those services accept requests from by default. With
  `autofix-ci`, it also gives git its read-only token after `tailor generate`
  finishes, because autofix.ci fetches the pull request head itself.
- GitHub Enterprise Server is not supported.

To stop committing, delete the workflow with
`tailor setup delete .github/workflows/tailor-autofix.yml`.

### Applying codemods on SDK upgrades

A pull request that upgrades `@tailor-platform/sdk`, such as one from Renovate,
may need the codemods that [`tailor upgrade`](./cli/upgrade.md) runs. Pass
`--codemod` to have the autofix workflow handle them; without it, the
workflow runs only `tailor generate`:

```bash
tailor setup ci autofix --codemod error          # fail the pull request until they are applied
tailor setup ci autofix --codemod deterministic  # commit what they rewrite
tailor setup ci autofix --codemod claude         # also have Claude finish what they leave for review
```

| `--codemod`                  | On a pull request that upgrades the SDK                                                                                                                                                    | Check fails |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------- |
| `warn`                       | Runs `tailor upgrade --dry-run` and reports the files it would rewrite and the changes it leaves for review, as warnings                                                                   | No          |
| `error`                      | Reports the same as errors, and fails the `tailor-codemod-result` job                                                                                                                      | Yes         |
| `deterministic`              | Commits what `tailor upgrade` rewrites together with what `tailor generate` changes, and reports the rest as warnings                                                                      | No          |
| `copilot`, `claude`, `codex` | As `deterministic`, then hands what is left for review to that AI coding agent and commits its edits (see [Handing reviews to an AI coding agent](#handing-reviews-to-an-ai-coding-agent)) | No          |

- **Which upgrade:** for each `--dir`, the workflow upgrades from the SDK
  version that the lockfile at the repository root resolves on the pull
  request's base branch to the version the pull request installs. When the
  base branch has no lockfile of that name, such as when the pull request
  switches package managers, it upgrades from 2.37.0, the oldest version
  `tailor setup ci autofix` supports. A pull request that keeps the version,
  or keeps the SDK linked from a workspace (such as with `workspace:*`), runs
  no codemod.
- **Reports:** the files left for you get annotations, and the job summary
  lists every file, with the migration prompt of each change left for review.
  Hand the prompt to an AI coding assistant, or follow it yourself.
- **Required check:** with `error`, require the `tailor-codemod-result` check
  to block the merge. The workflow still commits what `tailor generate`
  changes. `tailor-codemod-result` also fails when the `tailor-autofix` job
  fails or is cancelled, and is skipped, which counts as passing, when that
  job succeeds with nothing left.
- **Reviews keep matching:** a change left for review is found by the code it
  touches, and some codemods ask for a review of the whole app, so a review
  can still be reported after you finish the migration. With `error`, such a
  pull request keeps failing until the base branch has the new version.
- **Workflow files:** GitHub refuses a change to `.github/workflows` from the
  workflow token or from an App without the Workflows permission, so
  `deterministic` leaves those files out of the fix commit and reports them.
  Run `tailor upgrade --from <base version>` and commit them yourself.
- **Warnings** that `tailor upgrade` prints for code that may still need a
  manual migration stay warnings with every value.
- **Lockfile:** bun needs the text `bun.lock`, not `bun.lockb`. A `yarn.lock`
  does not record which app uses which version, so when the base branch has
  several SDK versions and the pull request changes them, the workflow fails and
  you run `tailor upgrade` yourself. Yarn 1 leaves workspace packages out of
  `yarn.lock`, so the workflow also fails for an app that takes the SDK from a
  workspace there.
- **Skipped pull requests:** fork and Dependabot pull requests skip the whole
  workflow (except fork pull requests with `autofix-ci`), so `error` does not
  check them, and a skipped check counts as passing.

#### Handing reviews to an AI coding agent

With `copilot`, `claude`, or `codex`, a job of its own, `tailor-codemod-agent`,
gives what the codemods leave for review to that agent, with the migration
prompts, and the fix commit carries the agent's edits. The job checks out the
pull request and applies the rewrites, but installs and runs none of the
project's code, so a dependency the pull request brings in cannot reach the
agent's credentials.

| `--codemod` | Agent                                                                                            | Repository secret                                                                                                                                                                                                                                                                                   |
| ----------- | ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `claude`    | [Claude Code](https://github.com/anthropics/claude-code-action)                                  | `TAILOR_AUTOFIX_ANTHROPIC_API_KEY`: an Anthropic API key                                                                                                                                                                                                                                            |
| `codex`     | [Codex](https://github.com/openai/codex-action)                                                  | `TAILOR_AUTOFIX_OPENAI_API_KEY`: an OpenAI API key                                                                                                                                                                                                                                                  |
| `copilot`   | [Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/use-copilot-cli-in-actions) | With `--copilot-auth pat` (default), `TAILOR_AUTOFIX_COPILOT_TOKEN`: a fine-grained personal access token with the Copilot Requests permission. With `--copilot-auth github-token`, none: the workflow token signs in, which needs the organization to allow Copilot CLI billed to the organization |

To choose the agent's model, set the `TAILOR_AUTOFIX_CLAUDE_MODEL`,
`TAILOR_AUTOFIX_CODEX_MODEL`, or `TAILOR_AUTOFIX_COPILOT_MODEL` repository
variable to a model name the agent accepts with `--model`. When it is unset,
the agent uses its default model.

`tailor setup ci env` prints the commands to set the secret, if any, and the
variable (see [Setting secrets and variables](#setting-secrets-and-variables)).

- **When the agent runs:** whenever `tailor upgrade` leaves changes for review,
  on a pull request from this repository, so on every push to such a pull
  request while they remain; each run is billed by the agent's provider. It
  does not run on fork pull requests, when the head commit is one of the
  workflow's own fix commits, or for a bot other than `renovate[bot]`, which
  the job reports in a notice or a warning.
- **What it may change:** the agent edits files, and neither commits nor
  pushes. Claude and Copilot run no commands; Codex runs them only in a sandbox
  without network access. The fix commit leaves out the agent's edits to
  `.github/workflows`, which it reports, and, with `claude`, the configuration
  files such as `.claude/` and `CLAUDE.md` that claude-code-action resets to the
  base branch's versions.
- **Commits:** a fix commit that carries the agent's edits is named
  `chore: apply the SDK upgrade with <agent>`. When those edits change what
  `tailor generate` writes, the next run adds a `chore: run tailor generate`
  commit.
- **Failures:** if the agent fails or runs out of its 20 minutes, the fix
  commit carries only what `tailor upgrade` and `tailor generate` changed, and
  a warning says so. If the `tailor-codemod-agent` job itself fails or is
  cancelled, such as when it runs out of its 30 minutes or cannot check out the
  pull request, nothing is committed, not even those changes. Re-run the
  workflow or push again.
- **Output that keeps changing:** if `tailor upgrade` and `tailor generate`
  still change files right after the `chore: run tailor generate` commit, the
  `tailor-autofix` job fails, and its error says the agent's edits in an
  earlier fix commit may be the cause. On a pull request from this repository,
  the `tailor-autofix-comment` job, which has write access to pull requests and
  runs none of the project's code, posts that error with a link to the run as a
  pull request comment, once per head commit.
- **Reports:** the warnings list every change that was left for review, as
  with `deterministic`, whether or not the agent finished it. Review the
  agent's edits in the fix commit.
- **Copilot:** GitHub warns that running Copilot CLI from a workflow step
  gives it broad access to the workflow environment. The job keeps it to
  editing files, without its shell, URL, and GitHub tools.

## Targeting a workspace

The generated `plan` and `deploy` jobs target a workspace by **id**, read from
the `TAILOR_PLATFORM_WORKSPACE_ID` GitHub Environment variable. They never
resolve a workspace by name and never create one. Set this variable per
environment before the first deploy.

Because the variable is scoped to a GitHub Environment, both the `plan` and
`deploy` jobs declare `environment:` so the value resolves. When you omit
`--environment`, the environment name defaults to the workspace name. With
`--split-plan-environment`, set the variable on the plan environment as well (see
[Running the plan job in its own environment](#running-the-plan-job-in-its-own-environment)).

1. Provision the workspace (once per environment) and obtain its id. For now
   this is a manual step:

   ```bash
   tailor workspace create   # copy the printed workspace id
   ```

2. Set the id as the Environment variable (the environment name is your
   `--environment` value, or the workspace name when omitted).
   `tailor setup ci env` prints this command together with the other secrets
   and variables each environment needs (see
   [Setting secrets and variables](#setting-secrets-and-variables)):

   ```bash
   gh variable set TAILOR_PLATFORM_WORKSPACE_ID --env=my-app-stg
   ```

If `TAILOR_PLATFORM_WORKSPACE_ID` is unset, `deploy` fails because the target
workspace is not provisioned, and `plan` reports that the workspace is not
provisioned yet instead of running a dry-run (see
[Empty entries in a workflow run](#empty-entries-in-a-workflow-run)).

If the target environment has required reviewers, that approval gate applies to
the `plan` job as well as `deploy`, because `plan` must enter the environment to
read the variable, unless a branch target runs `plan` in its own environment with
`--split-plan-environment`. (A token-based read that lets `plan` run without
entering the environment is planned.)

## Package manager

The generated workflow sets up your package manager, installs dependencies with
it, and runs `tailor` through it. `setup ci` detects the package manager from the
lockfile at the repository root (`pnpm-lock.yaml`, `yarn.lock`, `bun.lock`,
`bun.lockb`, `package-lock.json`, or `npm-shrinkwrap.json`), or, when there is
none, from the `packageManager` or `devEngines.packageManager` field of the root
`package.json`. When neither names one, `setup ci` stops instead of guessing.

Pass `--package-manager` (`pnpm`, `npm`, `yarn`, or `bun`) to choose it
yourself, for example to generate the workflow before the lockfile exists:

```bash
tailor setup ci branch --name my-app-stg --package-manager pnpm
```

The workflow installs dependencies at the repository root, so commit the
lockfile there before it runs. `tailor setup update` keeps a package manager
chosen with `--package-manager` and detects it again otherwise.

## Generated files

Running a workflow setup subcommand creates or updates:

### `.github/workflows/tailor-<workspace-name>.yml`

The workflow file. The `name:` field is set to `Tailor (<workspace-name>)` so
you can distinguish multiple workspaces in the Actions UI.

Every checkout in the workflow sets `persist-credentials: false`, so the GitHub
token is not left in `.git/config` while the job installs and runs your
project's code. The tag guard step passes the job token only to its
`git fetch`, and the plan step passes it to its `git fetch` and to the steps
that build and post the plan comment on the pull request; neither writes it to
`.git/config`.
If installing your dependencies fetches git repositories
that require authentication, configure the credentials in your own step.

The deploy step sets `TAILOR_DEPLOY_LOCK_WAIT_TIMEOUT: 5m`: when another run, such as a
deploy of another application or one from a developer's machine, holds the
workspace's [deploy lock](./cli/workspace.md#deploy-lock), the step waits up to
5 minutes for it before it fails with `DEPLOY_LOCK_HELD`. Within the same 5 minutes it
also waits for the script of a TailorDB migration that an earlier deploy left running,
and then fails with `MIGRATION_EXECUTION_ACTIVE`. A deploy that continues a multi-step
migration waits for the migration's run beyond those 5 minutes, until the job reaches its
`timeout-minutes` (30 as generated).

See [Customizing the generated workflow](#customizing-the-generated-workflow)
for what you can edit.

### `.github/workflows/tailor-autofix.yml`

The workflow `setup ci autofix` generates (see
[Committing generated files to pull requests](#committing-generated-files-to-pull-requests)).
You can customize it the same way.

### Customizing the generated workflow

The SDK owns the jobs and steps whose `id` starts with `tailor-`, and the
top-level `name:`, `on:`, and `permissions:`. Do not edit or rename them.
Everything else is yours, and re-running `setup` keeps it:

- **Your own jobs and steps.** Add them anywhere, with an `id` (if any) that
  does not start with `tailor-`: the prefix is reserved for the SDK, even in a
  job of your own. A step you add inside a managed job stays right after the managed step it
  followed. For example, add private registry authentication or a system
  dependency _before_ the managed `tailor-setup` step, and post-install extras
  (such as `playwright install`) _after_ it. A job of your own can depend on a
  managed job with `needs: tailor-deploy`.
- **Your own top-level keys**, such as a workflow-level `env:` or `defaults:`.
- **The top-level `concurrency:` of the preview and cleanup workflows.** The
  SDK writes a default, and re-running `setup` keeps your edits to it. If you
  delete it, re-running `setup` adds the default back.
- **Runtime settings of managed jobs:** `runs-on`, `timeout-minutes`,
  `container`, and `env`. If every managed job that re-running `setup` keeps
  uses the same `runs-on` you set, such as self-hosted runners, a managed job
  it adds (for example, the ERD preview jobs when you add `--erd-preview`)
  uses it too; otherwise, set the new job's `runs-on` yourself. On a managed
  job generated without an `environment:` (such as `tailor-tag-guard` or
  `tailor-erd-preview`), you can also add one, for example so a step you added
  there can read that GitHub Environment's secrets. The `environment:` of
  `tailor-plan`, `tailor-deploy`, and the preview jobs comes from
  `--environment`, so change it with that option instead.
- **These inputs of managed steps:** `ignore` on `tailor-generate-check` and
  `tailor-drift-check`, `fail-on-drift` on `tailor-drift-check`,
  `install-command` on `tailor-install`, `node-version-file` on
  `tailor-setup`, `label` on `tailor-plan`, `ttl` on `tailor-preview-deploy`,
  and `user-mapping` on `tailor-notify`.
- **Your own jobs in the `needs` of `tailor-result` and
  `tailor-preview-result`**, so they count toward the workflow's result (see
  [Requiring the workflow in branch protection](#requiring-the-workflow-in-branch-protection)).

In a preview workflow, the `tailor-preview-deploy` job exposes the per-PR
workspace as `workspace-id` and `workspace-name`, plus the JSON maps `app-urls`
and `console-urls`, so a job of your own can run tests or deploy extra assets
against it:

- `app-urls` maps every application name in the workspace, including existing
  applications, to its base URL. Append `/query` when making GraphQL requests.
- `console-urls` maps those names to their application pages in the Console.

Both maps are JSON object strings. They are `{}` when there are no applications;
if a URL lookup fails, the action emits a warning and returns `{}` for that map
without failing the deployment. For example,
`${{ fromJSON(needs.tailor-preview-deploy.outputs.app-urls)['core'] }}` reads the
base URL of the application named `core`.

Preview comments show an `App URL (name)` row and a `Console URL (name)` row for
each application. The legacy `app-url` output remains available for existing
jobs. Run `tailor setup update` to regenerate existing workflows with these
outputs and comment inputs.

```yaml
deploy-assets:
  needs: tailor-preview-deploy
  runs-on: ubuntu-latest
  environment: my-app
  env:
    TAILOR_PLATFORM_WORKSPACE_ID: ${{ needs.tailor-preview-deploy.outputs.workspace-id }}
    TAILOR_PLATFORM_MACHINE_USER_CLIENT_ID: ${{ vars.TAILOR_PLATFORM_MACHINE_USER_CLIENT_ID || secrets.TAILOR_PLATFORM_MACHINE_USER_CLIENT_ID }}
    TAILOR_PLATFORM_MACHINE_USER_CLIENT_SECRET: ${{ secrets.TAILOR_PLATFORM_MACHINE_USER_CLIENT_SECRET }}
  steps:
    # checkout, dependency installation, and your tailor commands
```

A job that runs `tailor` against the workspace needs the machine-user
[secrets](#secrets), so it declares the preview target's GitHub Environment
(the `--environment` value, or the workspace name when omitted) as above. A job
that only reads the URL outputs, such as end-to-end tests, does not.

The job is skipped whenever `tailor-preview-deploy` is skipped (see
[Pull requests that get a preview](#pull-requests-that-get-a-preview)).

A preview workspace expires 7 days (`ttl: 7d` on `tailor-preview-deploy`) after
the last push to its pull request. When a pull request is closed,
`tailor-preview-cleanup` deletes its workspace and also deletes the other
expired preview workspaces of the same workspace name in the folder
(`TAILOR_PLATFORM_FOLDER_ID`, or directly under the organization when unset), so
a workspace whose own cleanup never ran does not stay forever. A pull request
that stays idle past the `ttl` can have its workspace deleted while it is still
open; the next push creates a fresh one. Change `ttl` to keep previews longer or
shorter. Workflows generated before this was added get these settings the next
time you run `tailor setup update`.

A preview workspace last deployed before `ttl` was added to its workflow records
no expiry, so this sweep never deletes it. To find such leftovers, list the
preview workspaces created more than 7 days ago:

```bash
tailor workspace prune --name 'my-app-pr-[0-9]+' --older-than 7d \
  --folder-id <folder id> --limit 0 --dry-run
```

Pass `--organization-root <organization id>` instead of `--folder-id` when
`TAILOR_PLATFORM_FOLDER_ID` is unset. The list can include the previews of pull
requests that are still open: keep each of them with
`--exclude my-app-pr-<number>`, then run the command again without `--dry-run`.

Each new preview workflow run for a pull request, such as after a push, cancels
the run still in progress for it, including your jobs, so they do not keep
running against a workspace that the new run may redeploy. Closing the pull
request cancels it too, because the cleanup workflow runs in the same
concurrency group. If you change the group in one of the two workflows, change
it in the other, and build it only from values that are the same in both, such
as `github.event.pull_request.number`: `github.ref`, `github.workflow`, and
`github.event_name` differ between them, and `github.ref` is the default branch
for every pull request in the cleanup workflow. Events on a pull request that
stays closed, such as a label added after merging, do not cancel anything. A job with `if: always()` still
runs when its run is cancelled, and the new run waits for it to finish; use
`if: ${{ !cancelled() }}` instead so it stops with the run.

Likewise, the `tailor-deploy` job of a branch or tag workflow exposes the
deployed workspace as `workspace-id`, `app-urls`, `console-urls`, and the legacy
`app-url` to a job with `needs: tailor-deploy`. Reading them does not require the target's GitHub
Environment; a job that runs `tailor` against the workspace declares it for the
machine-user secrets, as in the preview example above.

Comments above your own jobs and steps and at the end of the file are kept too.
Comments inside managed jobs and steps, and edits to the header comment, are
not kept.

`setup check` reports an edit to a managed part, and re-running `setup` stops
on it; both name the edited job, step, or top-level key. Revert the edit, or
pass `--force` to reset the managed parts to the current template; `--force`
still keeps your own jobs, steps, and settings. A managed step you renamed to
an id without the `tailor-` prefix counts as your own, so `--force` adds the
managed one back next to it; rename it back instead of forcing. A managed job
you renamed still holds the SDK's `tailor-` steps, so `setup check` reports
them as reserved ids and `setup` stops on them, even with `--force`; rename the
job back. To start over from a clean template, delete the file and re-run
`setup`.

When a template update removes a managed job that contains steps of yours, or
a job of yours `needs` a removed job, `setup` stops and names them. Move those
steps into a job of your own (or update the `needs`) and re-run. `--force` drops
steps left inside a removed job. The `tailor-preview-cleanup` job, which moved
into its own workflow, keeps your steps instead (see
[Preview target](#preview-target-per-pull-request-workspace)).

`setup check` reports a job or step of yours whose `id` starts with `tailor-`,
and re-running `setup` stops on it, naming the id. Rename it; `--force` does
not rename or remove it.

Files generated by an older SDK version are compared as a whole, so the first
re-run after upgrading stops if you edited the file in any way. Re-run once with
`--force` to switch it to this model; your own jobs and steps are kept.

### Requiring the workflow in branch protection

Branch and preview workflows end with a job that reports the result of the
whole workflow: `tailor-result` in a branch workflow and
`tailor-preview-result` in a preview workflow. Its check is named after the
workspace, such as `tailor-result (my-app)`, so each workflow in the repository
has its own. Require that one check in branch protection instead of listing
the jobs one by one.

The job runs after every other SDK-managed job of the workflow, even when one
fails or the run is cancelled. It fails when a job in its `needs` failed or was
cancelled, and passes when they succeeded or were skipped, for example when the
preview deploy is skipped for a fork pull request. When a newer run cancels a
job of an older one, such as the preview deploy of a commit you pushed over,
the older run's check fails; the newer run reports its own.

To make jobs of your own count, add them to its `needs`. A matrix job is listed
once by its job id, however many combinations it expands to:

```yaml
tailor-preview-result:
  name: tailor-preview-result (my-app)
  needs:
    - tailor-preview-deploy
    - seed
    - e2e
```

Re-running `setup` keeps the jobs you add there and updates the `tailor-`
entries to the jobs the SDK generates. A job skipped because a job it needs
failed also counts as passing, so list every job of yours whose failure should
block merging, not only the last one: above, `seed` is listed because `e2e`
needs it.

With `--require label`, the preview workflow does not start when a pull request
is opened, so its check is not reported until the pull request is labeled,
reopened, or pushed to. With `--require ready`, a draft pull request skips the
preview deploy and its check passes; marking it ready for review starts the
workflow, so the deploy and its check follow right away. Tag workflows have no
such job: they run on tags, not on pull requests.

### `.github/tailor.lock`

A machine-owned JSON file that tracks which files the SDK manages, the inputs
they were generated from, and their content hashes, plus the id of every app in
the repository (see [App id](#app-id)). **Commit this file.** The SDK uses it to
recognize its own files on re-runs and to detect hand edits. The only part
meant for hand editing is `appIds`, and only to re-key an entry after moving an
app directory or to delete the entry of a removed app. A
[workspace config](./workspace.md) has no app id; the lock lists its path under
`workspaces`.

### App id

Every application has a stable id (a UUID) that the SDK uses to recognize the
resources it owns across renames. In a repository set up with `tailor setup`,
the id lives in `.github/tailor.lock` under `appIds`, keyed by the config
file's repository-relative path:

```jsonc
{
  "version": 2,
  "targets": [/* generated workflows */],
  "appIds": {
    "apps/order/tailor.config.ts": "d0a3398a-…",
    "apps/billing/tailor.config.ts": "7f21c4e0-…",
  },
}
```

`setup` records the id when it generates a workflow, and a local `tailor
deploy` records one for any config that has none yet. Because the key is the
config path, renaming the app keeps its id, and copying a config to a new
directory gives the copy a fresh id instead of the original's. If
`tailor.config.ts` still has an `id` field from before, `setup` or a local
`deploy` moves it into the lock and removes it from the config; a config `id`
that disagrees with the lock stops the command so you can decide which value
to keep.

In CI, `tailor deploy` never assigns an id — if one were assigned fresh on
each run, every deploy would create a brand-new application and lose ownership
of previously deployed resources. A config without a recorded id fails the
plan job with instructions to run `tailor deploy` locally and commit the lock.
If your pipeline intentionally deploys a fresh, throwaway application on every
run (for example an end-to-end test harness that creates and deletes its own
workspace), set `TAILOR_CI_ALLOW_ID_INJECTION=true` to let CI assign one.

When you move an app directory, its `appIds` entry still points at the old
path. Locally, `deploy` and `setup` notice the single unmatched entry and ask
whether the app was moved; answering yes re-keys the entry so the app keeps
its id. In CI, or when more than one entry is unmatched, the command stops and
asks you to re-key the entry (or delete entries of removed apps) by hand.
Re-run the relevant `setup` subcommand as well so the workflow's paths follow
the move.

## Secrets

The generated workflow requires one secret (the optional Slack token is listed in
[Setting secrets and variables](#setting-secrets-and-variables)):

| Secret                                       | Description                |
| -------------------------------------------- | -------------------------- |
| `TAILOR_PLATFORM_MACHINE_USER_CLIENT_SECRET` | Machine user client secret |

The machine user client ID is a variable, not a secret: it cannot authenticate
without the client secret. The generated workflow reads
`vars.TAILOR_PLATFORM_MACHINE_USER_CLIENT_ID` and falls back to
`secrets.TAILOR_PLATFORM_MACHINE_USER_CLIENT_ID`, so a repository that already
stores the client ID as a secret keeps working unchanged. Storing the client ID
as a secret is deprecated, and the fallback will be removed in a future release,
so move it to a variable (`gh variable set TAILOR_PLATFORM_MACHINE_USER_CLIENT_ID`)
and delete the secret.

Set the client secret as a secret and the client ID as a variable on the target
GitHub Environment (the `--environment` value, or the workspace name when
omitted); `tailor setup ci env` prints the commands (see
[Setting secrets and variables](#setting-secrets-and-variables)).

Setting them at the environment level isolates each target's credentials and
keeps them alongside that environment's `TAILOR_PLATFORM_WORKSPACE_ID`
variable. You can also set the client secret as a repository-level secret and the
client ID as a repository-level variable if every target shares one machine user,
but then any workflow on any branch can read them, so the environment's
protection rules no longer guard your deploys, and `tailor setup ci env --check`
warns about the client secret (see
[Checking what is registered](#checking-what-is-registered)). To share one machine
user and keep that protection, set the same client secret on each environment
instead. The plan environment of `--split-plan-environment` is the exception: give
it a machine user of its own (see
[Running the plan job in its own environment](#running-the-plan-job-in-its-own-environment)).

### Setting secrets and variables

`tailor setup ci env` reads `.github/tailor.lock` and prints, for every GitHub
Environment the generated workflows use, the commands that create the
environment (only when it does not exist yet) and set its secrets and
variables, followed by the repository secrets and variables the autofix
workflow needs. It is read-only, so re-run it whenever you add a target. When the
`origin` remote points at github.com, the output names that repository;
otherwise it names the repository `gh repo view` reports for the current
directory, with its host on GitHub Enterprise Server. Either way the commands
work from any directory. When neither names a repository, `gh` resolves it from
the current directory when you run the commands, and the Terraform output leaves
it as a placeholder.

```bash
tailor setup ci env                          # gh CLI commands (default)
tailor setup ci env --format terraform       # Terraform for the integrations/github provider
tailor setup ci env --environment my-app-stg # only one environment (repeat for several)
tailor setup ci env --check                  # check what is registered in GitHub (see below)
```

The list follows what each generated workflow actually reads:

| Name                                                 | Kind     | Targets                                             | Required | Where the value comes from                                                                                                                                                                                                                                                                                                                                                                 |
| ---------------------------------------------------- | -------- | --------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `TAILOR_PLATFORM_MACHINE_USER_CLIENT_ID`             | variable | all                                                 | yes      | Client ID of the platform machine user CI signs in as (an existing secret of the same name still works as a deprecated fallback); it needs an editor or admin role on the organization or folder that holds the workspace. An organization or folder admin creates one in the Tailor Console and grants it a role; without the required permission you cannot view or create machine users |
| `TAILOR_PLATFORM_MACHINE_USER_CLIENT_SECRET`         | secret   | all                                                 | yes      | Client secret of the same platform machine user                                                                                                                                                                                                                                                                                                                                            |
| `TAILOR_PLATFORM_WORKSPACE_ID`                       | variable | branch, tag                                         | yes      | `id` printed by `tailor workspace create`, or listed by `tailor workspace list`                                                                                                                                                                                                                                                                                                            |
| `TAILOR_PLATFORM_MIGRATION_TEST_SOURCE_WORKSPACE_ID` | variable | branch (migration test environment)                 | yes      | ID of the workspace the migration test starts from, set on the environment passed to `--migration-test-environment`; it is only read to build the temporary workspace. Needs the machine user's editor or admin role on that workspace's organization or folder                                                                                                                            |
| `TAILOR_PLATFORM_ORGANIZATION_ID`                    | variable | preview                                             | yes      | Organization to create the per-PR workspaces in (a machine user cannot create a workspace without one): `organizationId` listed by `tailor organization list`                                                                                                                                                                                                                              |
| `TAILOR_PLATFORM_FOLDER_ID`                          | variable | preview                                             | no       | Folder to create the per-PR workspaces in: `id` listed by `tailor organization folder list -o <organization id>`. When unset they go directly under the organization, which needs the machine user's role on the organization itself                                                                                                                                                       |
| `TAILOR_PLATFORM_FAIL_ON_DRIFT`                      | variable | all                                                 | no       | `true` to fail the drift check when it finds drift                                                                                                                                                                                                                                                                                                                                         |
| `TAILOR_SLACK_BOT_TOKEN`                             | secret   | branch, tag                                         | no       | Bot User OAuth Token (`xoxb-...`) of a Slack app with the `chat:write` scope                                                                                                                                                                                                                                                                                                               |
| `TAILOR_SLACK_CHANNEL_ID`                            | variable | branch, tag                                         | no       | Channel ID (`C...`) from the channel details in Slack; invite the bot to the channel                                                                                                                                                                                                                                                                                                       |
| `TAILOR_SLACK_USER_MAPPING`                          | variable | branch, tag                                         | no       | JSON object mapping GitHub usernames to Slack member IDs (for example `{"alice":"U0123456"}`) so notifications mention the actor; read only after you uncomment the `user-mapping` input of the `tailor-notify` step                                                                                                                                                                       |
| `TAILOR_AUTOFIX_APP_CLIENT_ID`                       | variable | autofix (`github-app`, `securefix`)                 | yes      | Client ID of the GitHub App that commits for the autofix workflow (with `securefix`, the securefix client App), from the App's settings page                                                                                                                                                                                                                                               |
| `TAILOR_AUTOFIX_APP_PRIVATE_KEY`                     | secret   | autofix (`github-app`, `securefix`)                 | yes      | Private key of the same App, generated on its settings page; pass the `.pem` file on standard input (`gh secret set TAILOR_AUTOFIX_APP_PRIVATE_KEY < key.pem`)                                                                                                                                                                                                                             |
| `TAILOR_AUTOFIX_ANTHROPIC_API_KEY`                   | secret   | autofix (`--codemod claude`)                        | yes      | API key the claude agent uses, created in the Claude Console                                                                                                                                                                                                                                                                                                                               |
| `TAILOR_AUTOFIX_OPENAI_API_KEY`                      | secret   | autofix (`--codemod codex`)                         | yes      | API key the codex agent uses, created on the OpenAI platform                                                                                                                                                                                                                                                                                                                               |
| `TAILOR_AUTOFIX_COPILOT_TOKEN`                       | secret   | autofix (`--codemod copilot`, `--copilot-auth pat`) | yes      | Fine-grained personal access token with the Copilot Requests permission, owned by an account with Copilot                                                                                                                                                                                                                                                                                  |
| `TAILOR_AUTOFIX_CLAUDE_MODEL`                        | variable | autofix (`--codemod claude`)                        | no       | Model the claude agent uses: a model name Claude Code accepts with `--model`. When unset, the agent uses its default model                                                                                                                                                                                                                                                                 |
| `TAILOR_AUTOFIX_CODEX_MODEL`                         | variable | autofix (`--codemod codex`)                         | no       | Model the codex agent uses: a model name Codex accepts with `--model`. When unset, the agent uses its default model                                                                                                                                                                                                                                                                        |
| `TAILOR_AUTOFIX_COPILOT_MODEL`                       | variable | autofix (`--codemod copilot`)                       | no       | Model the copilot agent uses: a model name Copilot CLI accepts with `--model`. When unset, the agent uses its default model                                                                                                                                                                                                                                                                |

The autofix workflow uses no GitHub Environment, so its entries are set on
the repository; the output lists them under the repository instead of an
environment.

A branch target generated with `--split-plan-environment` reads from two
environments. The plan environment needs its own
`TAILOR_PLATFORM_MACHINE_USER_CLIENT_ID` and
`TAILOR_PLATFORM_MACHINE_USER_CLIENT_SECRET`, for which a viewer role is enough,
and `TAILOR_PLATFORM_WORKSPACE_ID`; of the optional entries, only the plan job's
`TAILOR_PLATFORM_FAIL_ON_DRIFT` and `SEED_USER_PASSWORD` apply to it. A manual dry
run reads `SEED_USER_PASSWORD` from there, and pull requests can read it too, like
everything on that environment. The deploy environment needs the rest, without
`TAILOR_PLATFORM_FAIL_ON_DRIFT`.

See [Account management](https://docs.tailor.tech/administration/account-management)
for how organizations, folders, workspaces, and machine users relate.

Set `TAILOR_SLACK_BOT_TOKEN` and `TAILOR_SLACK_CHANNEL_ID` together to enable
Slack deploy notifications.

The `gh` output creates an environment only when GitHub reports it missing and
leaves optional entries commented out. Run the commands one at a time: each
`gh secret set` / `gh variable set` prompts for its value.

The Terraform output takes every value from an input variable (secrets are
`sensitive`) and creates an optional entry only when its variable is set, so no
value is written to the output. Terraform still stores the secret values in its
state in plain text, so keep the state encrypted and access-restricted, or set
the secrets with the `gh` output instead. Its header lists the steps with the variable
names for your environments: authenticate the provider, put non-secret values in
`terraform.tfvars`, pass secrets as `TF_VAR_<name>` environment variables, and
import each environment and variable that already exists (for example
`terraform import github_repository_environment.production my-repo:production`)
before `terraform apply`: creating a variable that already exists fails, while
secrets are overwritten. The generated environments ignore changes to their
protection settings (reviewers, wait timer, branch policy), so importing an
environment keeps the approval gate you configured; remove the `lifecycle` block
to manage those settings in Terraform instead.

### Checking what is registered

`tailor setup ci env --check` reads GitHub with `gh` and reports, for each
environment and for the repository entries of the autofix workflow, which of
these entries are registered. It fails when a required
entry is missing, reports missing optional entries without failing, and prints
the `gh` commands that set the missing entries, with where each value comes
from, and that move the client secret onto its environment (see below). It
changes nothing, and it checks names only, since GitHub never returns secret
values.

- An entry set on the repository, or on the organization and shared with the
  repository, counts as registered, because the workflow reads it from there when
  the environment does not set it. The report says where each entry was found.
- `TAILOR_PLATFORM_MACHINE_USER_CLIENT_SECRET` set on the repository or the
  organization is reported with ⚠, even when the environment also sets it: any
  workflow on any branch can read it there, so the environment's protection rules
  do not guard it. The check still passes. The printed commands set it on the
  environment, with the value you set on the repository or organization, and list
  a commented-out `gh secret delete` for the repository copy: run it once every
  environment and workflow that reads that secret has its own. An organization
  owner has to stop sharing an organization secret with the repository. The
  warning stops once the client secret is set only on the environments; when
  every target shares one machine user, set the same client secret on each of
  them.
- On the plan environment of `--split-plan-environment`, the machine user's
  client ID and client secret count only when set on that environment, since
  the plan job would otherwise sign in as the machine user set on the repository
  or organization.
- An entry registered as the other kind, such as `TAILOR_PLATFORM_WORKSPACE_ID`
  set as a secret, is reported as missing, because the workflow does not read it.
  `TAILOR_PLATFORM_MACHINE_USER_CLIENT_ID` set as a secret still counts, with a
  reminder to move it to a variable.
- `gh` must be installed and logged in (`gh auth login`) as an account with write
  access to the repository, which listing secrets and variables requires. GitHub
  answers 404 for a private repository the account cannot see, so the check
  reports that as an access problem, not as missing entries.

`--environment` narrows the check the same way, leaving out the repository
entries. `--check` cannot be combined with `--format terraform`.

### Empty entries in a workflow run

Each generated job that reads these entries checks them in a `tailor-env-check`
step before it uses them: right after `tailor-install` in the deploy, plan,
preview, cleanup, and migration test jobs, and before the step that needs them
in the autofix workflow. The step receives only whether each entry is set, never
its value.

- When a required entry the job reads is empty, the step fails the job with one
  error that names every empty entry and points to `tailor setup ci env --check`
  and `tailor setup ci env`. In the jobs listed above it also prints the output of
  `tailor setup ci env --environment <environment>` in its log.
- The plan job and the autofix workflow's agent job only warn. A pull request
  opened before the workspace exists does not fail on the empty
  `TAILOR_PLATFORM_WORKSPACE_ID` alone, and the codemods' changes are still
  committed when the agent cannot sign in.
- Empty optional entries are listed on one line of the log, without failing.
  The preview cleanup job counts `TAILOR_PLATFORM_ORGANIZATION_ID` among them,
  since it needs the organization only to delete expired preview workspaces.

## GitHub Environments (approval gate)

Both the `plan` and `deploy` jobs are associated with a GitHub Environment — the
`--environment` value, or the workspace name when omitted. The environment holds
that target's `TAILOR_PLATFORM_WORKSPACE_ID` variable and machine-user secrets,
and lets you:

- **Require reviewer approval** before the jobs run (suitable for production).
- **Scope secrets and the workspace-id variable** to specific environments so
  staging and production deploy to separate workspaces with separate machine
  users.

To configure the environment, go to your repository's **Settings → Environments**
and create an environment whose name matches the target's environment. Add
required reviewers, the `TAILOR_PLATFORM_WORKSPACE_ID` variable, and the
environment-scoped secrets there.

Required reviewers gate the `plan` job as well, because `plan` must enter the
environment to read `TAILOR_PLATFORM_WORKSPACE_ID`. (A token-based read that
lets `plan` run without entering the environment is planned.) On a branch target,
`--split-plan-environment` moves `plan` into an environment of its own, whose
settings then apply to it instead (see
[Running the plan job in its own environment](#running-the-plan-job-in-its-own-environment)).

## Manual runs and dry-run

You can trigger the workflow manually from **Actions → Run workflow**. The
`dry-run` input (boolean, default `false`) runs the plan job without
deploying. Use this to preview what would change before executing a rollback
or an out-of-band deploy. With `dry-run` off, a branch-target dispatch goes
straight to deploy (like a push), while a tag-target dispatch runs plan first
and then deploys.

By default you can select any branch or tag when dispatching manually, and it
deploys that ref. For tag targets, the tag-guard check is skipped for manual
dispatches, so you can deploy any commit regardless of branch membership.

### Restricting manual deploys

Pass `--restrict-dispatch` to `setup ci branch` or `setup ci tag` to limit what a manual dispatch with `dry-run` off can
deploy:

- **Branch target:** only the target branch. Dispatching another branch skips
  the deploy job.
- **Tag target:** only a tag. With `--branch`, the tag must also pass the
  reachability guard. The tag does not have to match `--tag-pattern`.

Dry runs stay available from any ref. Re-run `setup` with the flag each time you
regenerate the workflow; it is not carried over from the previous run.

The flag guards against deploying the wrong ref by mistake. It is not an access
control: a manual dispatch runs the workflow file from the selected ref, so
anyone who can push a branch can remove the check there. To enforce which refs
can deploy, configure **Deployment branches and tags** on the target's GitHub
Environment and keep the machine-user secrets on that environment. Because the
plan job also enters the environment, allow `refs/pull/*/merge` as well so pull
request plans keep running, and note that dry runs from other branches are then
rejected too. On a branch target, `--split-plan-environment` moves the plan job,
dry runs included, into an environment of its own instead, so the deploy
environment can allow the target branch alone once the migration test job, if
any, has its own environment as well (see
[Running the plan job in its own environment](#running-the-plan-job-in-its-own-environment)).

## Seeding the workspace after deploy

Pass `--seed` to `setup ci branch`, `setup ci tag`, or `setup ci preview` to seed
the workspace with `tailor seed apply` right after each deploy. Add
`--seed-dataset <name>` (repeatable, implies `--seed`) to apply
[datasets](https://github.com/tailor-platform/sdk/tree/main/packages/sdk-plugin-seed#datasets)
on top of the base seed data:

```bash
tailor setup ci branch --seed-dataset stg
tailor setup ci preview --region us-west --seed-dataset preview
```

The deploy job gains a `tailor-seed` step after the deploy step. Branch targets
validate seed data before deploy and also in the PR or dry-run plan job; tag
targets validate it in the plan job before deploy. Both use
`tailor seed validate --upsert` with the selected datasets to check the `id`
and required fields that `seed apply --upsert` needs. Preview targets validate
and apply the data after deploy.

| Target      | Seeds with                           | Effect                                                                        |
| ----------- | ------------------------------------ | ----------------------------------------------------------------------------- |
| branch, tag | `tailor seed apply --upsert`         | The fields of each committed seed row are written; other rows are kept        |
| preview     | `tailor seed apply --truncate --yes` | The preview workspace is emptied, IdP users included, and seeded from scratch |

The seed steps read the optional `SEED_USER_PASSWORD` secret of the GitHub
Environment and pass it to `tailor seed`, which uses it as the password of `_User`
rows that have none. Set it with `tailor setup ci env`. Validation on pull
requests gets a fixed placeholder instead of the secret, since it only checks that
a password exists.

Setup stops unless the config uses `seedPlugin` with `machineUserName`, which
names the machine user that seeds, and an existing `<distPath>/data/` directory.
Every `--seed-dataset` must name an entry of
the `seedPlugin` `datasets` option or a directory under `<distPath>/data/`.
Commit the dataset directories the workflow seeds: a gitignored dataset such as
a per-developer `local/` is not in the CI checkout.
Install `@tailor-platform/sdk-plugin-seed` so the `tailor seed` commands resolve
in CI. For branch and tag targets, use a version that supports
`tailor seed validate --upsert`; update the setup and seed plugins together.
Give every TailorDB seed row an `id` and
every field its table requires: `--upsert` matches rows by id, so run
`tailor seed fill` and commit the result.
Seeding is available for a target that deploys one app.

Before enabling it, note that:

- Every branch or tag deploy writes the fields of the committed seed rows over
  the workspace, `_User` rows and their passwords included, so an edit to one of
  those fields in the workspace is undone. Each row is updated like any other update: update hooks
  and validation run, `updatedAt` changes, and executors with
  `recordUpdatedTrigger` fire once per seeded row on every deploy.
- Every preview deploy deletes the data reviewers added to the preview
  workspace. That is every push to a pull request that
  [gets a preview](#pull-requests-that-get-a-preview), and with
  `--require label` also every label added to it, since each one redeploys the
  preview.
- A seed failure fails the deploy job and its notification, although the deploy
  itself went through.
- The step shares the deploy job's timeout. IdP users take about a second each.
- Steps you added after the deploy step stay right after it, so they run before
  `tailor-seed`. Move a step below `tailor-seed` when it needs the seeded data,
  and move it again if you regenerate without `--seed` and then with it.
- `tailor-seed` is an SDK-managed step. To seed another way (a different mode,
  `--skip-idp`, a condition), leave `--seed` off and add your own step.

Re-run `setup ci` with the flags each time you regenerate the workflow; `setup
update` keeps them.

## Monorepo setup

For a monorepo where your SDK app lives in a subdirectory, pass `--dir`:

```bash
tailor setup ci branch --name my-app --dir apps/backend
```

The `working-directory` for SDK commands is set accordingly, and the workflow
only plans and deploys when that subdirectory or the generated workflow file
changes. The workflow itself starts on every pull request and push: a
`tailor-changes` job checks whether the change touches `apps/backend/**` or the
generated workflow file itself, and the plan, deploy, ERD preview, and
architecture preview jobs are skipped when it does not. A skipped job reports
success, so you can require the workflow's
[result check](#requiring-the-workflow-in-branch-protection) in branch
protection; a workflow that a `paths` trigger filter never started would leave
it pending instead. If the `tailor-changes` job itself fails (for example, on a
GitHub API error), the plan, deploy, ERD preview, and architecture preview jobs
fail too instead of being skipped, so a required check blocks merging and
nothing is deployed. Re-run the failed jobs once the cause is gone.

### Deploying several apps together

To deploy several apps to the same workspace from one workflow, repeat `--dir`
and pass `--name` for the workflow:

```bash
tailor setup ci branch --name erp --dir apps/erp/backend --dir apps/users/backend
```

`setup ci branch`, `setup ci tag`, and `setup ci preview` accept repeated
`--dir`. To deploy them from one config instead, see
[Workspace configs](#workspace-configs-beta). The workflow plans and deploys every app's `tailor.config.ts` in one
[multi-config deploy](./cli/application.md#deploy) from the repository root, so
an app can reference resources of another app with `external: true`. Add
`@tailor-platform/sdk` to the root `package.json` so the `tailor` CLI resolves
there; setup stops until it is declared. The generate check runs for each app
directory, as do seed validation and the migration drift check on branch and tag
workflows, and a change under any app directory runs the workflow's jobs.

With `--erd-preview`, each TailorDB namespace is previewed from the app that
owns it. A namespace may be owned by only one app; the others reference it with
`external: true`.

With more than one app, the preview comment lists each application's base URL
and Console URL.

### Workspace configs (Beta)

A [workspace config](./workspace.md) declares every app of the workspace in one
`tailor.config.ts`, so pass its directory as the only `--dir` (or omit `--dir`
for the repository root):

```bash
tailor setup ci branch --name erp --dir apps/erp
```

A `defineWorkspace()` config requires `--name`; a `defineApp()` config defaults
to its application name. The workflow runs the generate check, seed validation,
the migration drift check, the plan, and the deploy once for the whole
workspace, and `.github/tailor.lock` records the config's path under
`workspaces` instead of an app id. Moving from repeated `--dir`, use the same
`--name` so the existing workflow is regenerated. `--erd-preview` and
`--architecture-preview` are not available for a workspace config yet, and
`--migration-test` without `--migration-test-data seed` needs a config that
deploys one application listing every TailorDB namespace with migrations, since
the migration test copies that application's data.

The deploy job runs `tailor deploy --yes`, so the first deploy after moving
from `defineConfig()` configs takes their resources over without asking; see
[First Deploy After `defineConfig()`](./workspace.md#first-deploy-after-defineconfig).

### Running on changes outside the app directories

When the apps depend on code outside their directories, such as a frontend or
shared packages, add those paths with `--paths` on `setup ci branch` or
`setup ci preview`. Repeat it for each pattern:

```bash
tailor setup ci preview --name erp --region asia-northeast \
  --dir apps/erp/backend --dir apps/users/backend \
  --paths "apps/*/frontend/**" --paths "modules/**" --paths pnpm-lock.yaml
```

The patterns are checked after the app directories and the generated workflow
file, in order, and the last pattern that matches a changed file decides whether
it counts. A change to the workflow file alone runs the generated plan, deploy,
and preview jobs, and with them any job of yours that needs them, in the pull
request or push that makes the change; to skip the jobs for such a change,
exclude the file, for example `--paths '!.github/workflows/tailor-erp.yml'`
(`tailor-erp-preview.yml` for the preview workflow). `*` matches
within one path segment, `**` matches any number of segments, and a pattern
starting with `!` excludes matching paths, so it can also exclude files inside
an app directory, for example `--paths '!apps/erp/backend/**/*.md'`. Other glob
characters (`?`, `+`, `[ ]`, `{ }`, `( )`, and `\`) are not supported, and
`setup ci` rejects a pattern that contains them. An app at the repository root already
runs on every change, so `--paths` is not accepted with `--dir .`.

## Rollback

`tailor deploy` is declarative: redeploying a past configuration returns
the platform to that state. The recommended rollback approaches are:

### Option 1 — Revert the commit (branch target)

```bash
git revert <commit-sha>
git push
```

The push triggers the deploy job, which applies the reverted configuration. To
preview the diff first, open the revert as a pull request (the plan job comments
the diff) or use a `dry-run: true` manual dispatch before merging.

### Option 2 — Advance the tag (tag target)

Move the production tag to an earlier commit:

```bash
git tag -f v1.2.3 <earlier-commit-sha>
git push --force-with-lease origin v1.2.3
```

Or create a new tag that points to the earlier commit:

```bash
git tag v1.2.4 <earlier-commit-sha>
git push origin v1.2.4
```

### Option 3 — Manual dispatch with dry-run verification

1. Go to **Actions → `Tailor (<workspace-name>)` → Run workflow**.
2. Enter the tag or ref you want to redeploy.
3. Set `dry-run` to `true` and run. Inspect the plan output.
4. Run again with `dry-run` set to `false`.

For tag targets, the tag-guard step is bypassed on manual dispatch, so you can
dispatch from any ref. Environment approval (if configured) applies as usual.
With `--restrict-dispatch`, step 4 deploys only a tag that passes the guard, and
a branch target deploys only its target branch, so use Option 1 there.

### Rollback limitations

- **Schema and data are not rolled back.** If the older config expects a schema
  state that no longer exists, the plan may show errors. In that case, review
  the diff carefully before proceeding.
- **Seed data** is not rolled back. Without `--seed`, the pipeline does not
  touch it; with `--seed`, deploying an older commit seeds the rows committed
  there on top of the current data.
- **Static websites** are not yet integrated into the generated pipeline.
  Static asset rollbacks must be performed manually.

## Multi-environment example

A typical setup with staging and production:

```bash
# Staging: main → stg (deploy on every push to main)
tailor setup ci branch --name my-app-stg

# Production: tagged commits → prod, with approval gate and branch guard
tailor setup ci tag --name my-app-prod \
  --branch main --environment production
```

Then provision each workspace and set its id and the machine-user credentials
on the matching environment (the staging target's environment defaults to
`my-app-stg`; production uses `production`). `tailor setup ci env` prints the
commands for both environments:

```bash
tailor setup ci env
```

Commit both workflow files and `.github/tailor.lock`.

## GitHub Enterprise Server

The generated workflows also run on GitHub Enterprise Server. Prepare the
server and its runners first:

- **Runners:** GitHub Enterprise Server has no GitHub-hosted runners. Change
  `runs-on` on the managed jobs to the labels of your self-hosted runners;
  re-running `setup` keeps it (see
  [Customizing the generated workflow](#customizing-the-generated-workflow)).
  The runners need Actions runner 2.327.1 or later, which runs the Node 24
  actions the workflows use, and `gh` and `jq` on `PATH` (plus `node` with
  `--erd-preview`). With `--erd-preview`, when the PR's base branch uses
  yarn, the ERD preview job installs Corepack from the npm registry, and
  Corepack downloads the Yarn version that the branch declares in
  `packageManager` or `devEngines.packageManager` (Yarn 1 when it declares
  none) from `repo.yarnpkg.com` (Yarn 2 and later) or `registry.yarnpkg.com`
  (Yarn 1), so the runners need access to them.
- **Actions from github.com:** the workflows use `tailor-platform/actions`,
  `actions/cache`, `actions/checkout`, `actions/setup-node`,
  `pnpm/action-setup`, and `oven-sh/setup-bun` (and `actions/upload-artifact`
  with `--erd-preview`).
  Make them available on the server with GitHub Connect or `actions-sync`. The
  server ships its own copies of the `actions/*` ones, which may not include
  the pinned versions: update them with `actions-sync`, or, with GitHub
  Connect, delete them from the server's `actions` organization (see GitHub's
  [Using the latest version of the official bundled actions](https://docs.github.com/en/enterprise-server@latest/admin/managing-github-actions-for-your-enterprise/managing-access-to-actions-from-githubcom/using-the-latest-version-of-the-official-bundled-actions)).
- **Actions cache service:** the plan, deploy, and preview deployment jobs keep
  the SDK's bundles with `actions/cache`, so that later runs rebuild only the
  bundles whose sources changed. For this to take effect, make sure the server's
  Actions cache service is enabled (see `ghe-actions-cache-enable` in GitHub's
  [Command-line utilities](https://docs.github.com/en/enterprise-server@latest/admin/administering-your-instance/administering-your-instance-from-the-command-line/command-line-utilities#ghe-actions-cache-enable)).
  Without it, the jobs still succeed but rebuild every bundle on each run.
- **Autofix workflow:** `tailor setup ci autofix` is not supported.
- **Pull request artifacts:** `--pr-artifacts` and `--architecture-preview`
  are not supported.
- **Environment settings:** sign `gh` in to the server
  (`gh auth login --hostname <host>`) before you run `tailor setup ci env` in a
  clone of the repository, so that the `gh` commands it prints and its Terraform
  output target the server. When `gh` cannot tell the repository, the output
  says to export `GH_HOST=<host>` before running the `gh` commands, or
  `GITHUB_BASE_URL=https://<host>/` before running Terraform, so that they
  call the server instead of github.com.

With `--erd-preview`, also pass `--ghes`:

```bash
tailor setup ci branch --name my-app-stg --erd-preview --ghes
```

GitHub Enterprise Server does not support `actions/upload-artifact` v4 or
later, which the workflow uses to upload each ERD viewer unzipped. With
`--ghes`, the workflow uploads it with v3 instead, so each viewer is a zip
file, and the PR comment links to the workflow run, which lists the artifacts.
`setup update` keeps `--ghes`; pass it again whenever you re-run
`setup ci branch`, or the workflow switches back to the upload that GitHub
Enterprise Server does not support.

## Keeping dependencies and actions updated

Run this command once from the repository root to add Renovate configuration:

```bash
tailor setup deps
```

It generates `renovate.json`, which extends Tailor's shared Renovate preset. The
preset groups `@tailor-platform/*` package updates into one pull request and
lets Renovate update the SHA-pinned GitHub Actions used by generated workflows.
Enable Renovate for the repository by following the
[Renovate onboarding guide](https://docs.renovatebot.com/getting-started/installing-onboarding/),
then commit the generated file.

If the repository already has Renovate configuration, the command adds
`github>tailor-inc/renovate-config` to its `extends` array in place instead of
writing a new file, leaving your other settings untouched. It checks Renovate's
standard root, `.github`, `.gitlab`, and `.renovaterc` locations, including the
deprecated `package.json` configuration. When that configuration already extends
the preset, the command reports that Renovate is set up and changes nothing.

JSONC and JSON5 configurations are updated in place while preserving their
comments and formatting. Configurations that Renovate itself cannot load — such
as invalid syntax, or duplicate keys outside JSON5 — are left unchanged and
reported for manual inspection.

`renovate.json` is yours to edit — it is not tracked in `.github/tailor.lock`.
Add your own rules freely; re-running `tailor setup deps` does not overwrite
them. To remove it, delete the file.

Renovate updates the SDK dependency and action pins, but it does not regenerate
the workflow template. After an SDK update, `tailor setup check` reports a
template-version warning until you run
[`tailor setup update`](#updating-the-generated-workflow).

## Checking for drift

`tailor setup check` audits the workflows recorded in
`.github/tailor.lock` against your current config and repository, without
writing anything. It reports when a workflow file is missing or its SDK-managed
parts were edited by hand, a job or step of yours uses the reserved `tailor-`
prefix, a newer template is available, `tailor.config.ts` is no longer under the recorded
`--dir`, the seed data that a job generated with `--seed` or
`--migration-test-data seed` loads is missing, or the repository default branch no longer matches a branch target's
trigger. It audits the autofix workflow the same way, along with each app
directory it runs `tailor generate` in. It also reports a `.github/tailor-sdk.lock` left by an older setup,
with the files it generated that `.github/tailor.lock` does not track, since
the workflows among them still run, and prints the `git rm` command that
removes them.
It exits non-zero when it finds drift, so you can run it in CI. Each
finding ends with its rule key, as `(ignore key: <rule>)`. Run
[`tailor setup update`](#updating-the-generated-workflow) to regenerate the
workflows it reports.

Workflows generated by `setup ci branch`, `setup ci tag`, and `setup ci preview`
self-audit: each contains a `tailor-drift-check` step that
runs the check in CI. Preview workflows run it in `tailor-preview-deploy`, so
the check is skipped whenever that job is (see
[Pull requests that get a preview](#pull-requests-that-get-a-preview)). A single
run audits every workflow recorded in `.github/tailor.lock`.

Drift findings are advisory by default. Set the repository variable
`TAILOR_PLATFORM_FAIL_ON_DRIFT` to `true` to make unsuppressed findings fail
the job. Execution and configuration errors fail regardless of this variable.

To keep an intentional deviation, list its rule key in the `ignore` input of
the `tailor-drift-check` step, separating several keys with commas on one
line:

```yaml
- id: tailor-drift-check
  with:
    # ...
    ignore: default-branch,template-version
```

The step then logs those findings without a warning and does not count them
toward `TAILOR_PLATFORM_FAIL_ON_DRIFT`; the step summary still lists them
and counts them as suppressed. A key suppresses that rule for every workflow
the run audits, and a key that matches no rule is accepted without an error,
so copy it from the finding. Set `ignore` in each workflow that has the step,
since each one runs its own check. Re-running `setup` keeps the input (see
[Customizing the generated workflow](#customizing-the-generated-workflow)).
`ignore` applies only to this step: `tailor setup check` run locally still
reports every finding.

`check` compares only the generated files, `.github/tailor.lock` (and a
leftover `.github/tailor-sdk.lock`), and the config; it does not read the
GitHub Environment secrets and variables, so it
runs the same on your own machine and in CI. Run `tailor setup ci env` to list
what each environment needs.

## Updating the generated workflow

When you upgrade the SDK, run `tailor setup update` from the repository root to
pick up template improvements:

```bash
tailor setup update
```

It regenerates every workflow recorded in
`.github/tailor.lock` with the flags each one was generated with, so you do not
have to re-type `setup ci branch`, `setup ci tag`, and the rest one by one.
Your own jobs, steps, and settings are kept (see
[Customizing the generated workflow](#customizing-the-generated-workflow)). A
branch that was detected from the repository default branch and a
[package manager](#package-manager) that was detected from the repository root
are detected again, and the parts that follow your config — the migration drift
check, seed validation, and ERD preview namespaces — are derived from the
current `tailor.config.ts`.

A workflow that cannot be regenerated, for example because you edited a managed
part, does not stop the others: `update` regenerates the rest, then lists the
workflows it could not update and exits non-zero. Revert the edit, or run
`tailor setup update --force` to reset the managed parts of every workflow.

To change a flag for one target, re-run its `setup ci` subcommand with the new
flags and every flag you passed before except `--force`: one you leave out goes
back to its default. `.github/tailor.lock` records them, and later updates reuse
them.
