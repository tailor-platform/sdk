# llm-challenge

Hard problems for coding agents that use `@tailor-platform/sdk`, and a way to run them in a clean container and read what the agent did. Use it to find where the SDK, its docs, or its guides make an agent slow or wrong, and to compare a change against a baseline.

There is no score. A run is judged by `problems/<id>/acceptance.md` and by its session log.

## Setup

1. Start a Docker runtime (Colima: `colima start`).
2. Give the solver a token: run `claude setup-token` in your own terminal and save it to `~/.config/llm-challenge/claude-oauth-token` (mode `0600`), or set `CLAUDE_CODE_OAUTH_TOKEN`.
3. For a problem with `prepare.sh`, create a folder and a machine user once, as [Workspaces](#workspaces) describes.

A run makes real model calls on that account, for up to `--max-seconds`, except with `--solution`.

## Run

```bash
pnpm -C llm-challenge challenge tool-library
```

`tool-library` deploys to a workspace, so it needs the setup in [Workspaces](#workspaces).

`ferry-workspace` starts from several `defineConfig()` configs, so it needs version 2 of the SDK. Its schedules run during a run too: one every Monday at 05:00 UTC, and one at 23:55 UTC, for which one solver waited 46 minutes. Start it outside 21:30 to 24:00 UTC.

Options: `--sdk-ref <ref>` (default `HEAD`; uncommitted changes are not included), `--overlay <dir>` (files laid over the workspace, such as `AGENTS.md` or a guide), `--model` (default `claude-opus-5-5`), `--effort` (default `xhigh`), `--max-seconds` (default `7200`), `--solution <dir>` (below).

`--solution <dir>` runs a known answer in place of the solver, to check `check.sh` against it. Where the solver would start, after the setup and `prepare.sh`, the directory is laid over the workspace. A `solve.sh` at its top is then moved out of the workspace and run with `sh` in `/workspace`, with the variables the solver gets except the Claude token, for up to `--max-seconds`; its output goes to `out/solve.log`. Deploying the answer is up to `solve.sh`: without one, `check.sh` checks the answer's files against the starting deployment. An empty directory checks the untouched workspace. No Claude token is needed, and `--model` and `--effort` are refused, as is a directory holding `.git`, `node_modules`, or `tailor-platform-sdk.tgz`, which would replace the run's own.

The SDK is packed from the ref and cached in `.cache/`. The run reads the problem, the overlay, and the solution when it starts, so edits made while it runs reach only later runs. The container gets the workspace, the overlay, the solution, and the packed SDK by copy, mounts nothing from the host, and is removed at the end. Only the solver receives the Claude token. The workspace is cleaned of ignored files before the agent starts. Interrupting a run (Ctrl-C) still collects what the solver wrote. Claude Code's version is pinned in `run.ts` on purpose: changing it changes what is measured. Dependencies without a lockfile, such as the workspace's, can drift between runs. The network is open, and web tools are disallowed but a shell command is not stopped from fetching a page.

## Workspaces

A problem with `prepare.sh` runs against a Tailor workspace of its own. The run creates the workspace in a folder of yours, runs `prepare.sh` in the container to deploy the problem's starting state, gives the solver or `solve.sh` and `check.sh` a platform machine user, and deletes the workspace at the end. Each run also deletes every workspace in the folder older than a day, so the ones a run could not delete, or that a solver created, do not pile up: keep nothing else in that folder.

The machine user has the editor role on that folder only. It can create, deploy to, and delete workspaces there, and reaches nothing outside it. The solver receives its client secret, so runs that share the folder can see, deploy to, and delete each other's workspaces.

Set it up once, logged in as yourself and with the SDK built, from the repository root. The client secret appears only in the response that creates the machine user, so it goes straight to the file:

```bash
tailor() { pnpm -s -C packages/sdk exec tailor "$@"; }
org=<organization ID>   # tailor organization list
parent=<your folder ID> # tailor organization tree -o "$org"
file=~/.config/llm-challenge/tailor-machine-user.json
(
  set -euo pipefail
  test ! -e "$file" || { echo "$file exists" >&2; exit 1; }
  mkdir -p -m 700 "$(dirname "$file")"
  folder=$(tailor api CreateOrganizationFolder -f organizationId="$org" -f parentFolderId="$parent" \
    -f folderName=llm-challenge --json | jq -er .folder.id)
  umask 077
  tailor api CreateControlplaneMachineUser -f organizationId="$org" -f folderId="$folder" \
    -f name=llm-challenge --json |
    jq '.machineUser | {organizationId, folderId, machineUserId: .id, clientId, clientSecret}' >"$file"
  tailor api GrantOrganizationFolderAccess -f organizationId="$org" -f folderId="$folder" \
    -f role=FOLDER_ROLE_EDITOR -f machineUserId="$(jq -er .machineUserId "$file")"
)
```

## Results

`results/<run-id>/`:

- `run.json`: options, `problemTree`, SDK commit, exit codes, `timedOut`, turns, usage, cost, and the models that answered in the main session (`servedModels` differs from `model` when the API substituted one). `missing` says what could not be collected, and `failure` why a run stopped. A run with `failure` exits 1, and so does a run with `--solution` whose `check.sh` fails. A run with a workspace adds `workspaceId` and `workspaceDeleted`. `warnings` lists each step that failed without stopping the run, such as copying `check.sh`, the prune, a login, or the delete. A run with `--solution` records the directory as `solution`; its `exitCode` and `timedOut` are those of `solve.sh`, and its `model`, `effort`, and `servedModels` describe no session.
  - `problemTree` is the Git tree id of `problems/<id>/` when the run started, and the run uses that tree's files. Uncommitted files count, and so do files that only the repository's root `.gitignore` ignores, such as a `tailor.d.ts` generated in the workspace. Files that a `.gitignore` in the problem, `.git/info/exclude`, or your global excludes ignore are left out, even committed ones; the patterns of the last two match as if `problems/<id>/` were the repository root. A version with none of these has the id that `git rev-parse <ref>:llm-challenge/problems/<id>` prints. `git diff <id-a> <id-b>` shows how the problem differs between two runs. An id of uncommitted files works in this clone until Git prunes it, two weeks by default.
- `session/`: Claude Code's session log, `<project>/<session>.jsonl`, with subagents below `<session>/subagents/`. A run with `--solution` has none.
- `out/`: the solver's `stream.jsonl` and `stderr.log`, or `solve.log` from `solve.sh`, and `check.log` from `problems/<id>/check.sh`.
- `workspace/`: the final workspace without `node_modules`. The first Git commit is the workspace before the solver or the solution: the problem, the overlay, the generated files and lockfile of the setup, and what `prepare.sh` wrote.

The Claude token and the machine user's client secret are redacted in text and binary files, except in `.git` objects, which are compressed. The machine user's access tokens, which expire after an hour, are not.

## Grade a run

List the solver's tool calls, numbered in the order the session made them:

```bash
pnpm -C llm-challenge calls <results-dir> [--range <from>-<to>] [--grep <regex>]
```

Each line shows the number, the minutes since the session started, `ERR` when the call failed, the tool, the head of its input, and the tail of its output. The last line counts the selected calls, the span: the minutes from the first one's start to the latest end among them, and the minutes in which at least one of them was running. A relative `<results-dir>` is resolved from the directory you run `pnpm` in.

Grade each run with a fresh read-only subagent. Give it the results directory and the run's `acceptance.md`, which `git show <problemTree>:acceptance.md` prints, and ask for:

- a holds, fails, or unclear verdict on each item, with evidence: `file:line` in the final `workspace/`, or a call number from `calls`;
- the observations "Also note" asks for;
- the call ranges where the solver made no progress.

One run is a baseline, not a conclusion. Draw conclusions from a before and after pair on the same problem that differ in one option, such as `--sdk-ref`. Compare correctness, turns, minutes, cost, and the calls and span of the phase the change targets. A few runs show friction; they do not show a difference in success rate.

## Add a problem

Create `problems/<id>/` with `prompt.md` (what the agent sees), `acceptance.md` (hidden), `check.sh` (hidden, runs in the container, exits non-zero on a failure), and `workspace/` (an app whose `package.json` depends on `file:./tailor-platform-sdk.tgz`).

- Prefer a composite problem close to a real project, but invent the business: this repository is public.
- State outcomes in the prompt, not the steps or the APIs.
- When `check.sh` compares `src/generated` with what `pnpm generate` writes, say in `prompt.md` that it stays that way: one solver ran a formatter over it, and nothing else in its answer was wrong.
- Verify every SDK fact an acceptance item states against the docs or the source.
- Confirm with `--solution` that `check.sh` fails on the untouched workspace (an empty directory) and on wrong answers, and passes on a reference answer and on a second one of another design. Run the second one again after each change to `check.sh`: two new checks of `lido-purchases` read a status right after the answer, and only the design that sets it a moment later failed them. Keep these answers out of this repository: it is public.
- Do not let dependency updates edit the workspace: it is a baseline. `renovate.json` excludes it.
- For a problem that needs a deployed app, add `prepare.sh` (hidden). It runs in `/workspace` after the setup, so with the overlay and the SDK under test, to deploy the starting state, such as `tailor deploy --yes` and seed rows. `TAILOR_PLATFORM_WORKSPACE_ID`, `TAILOR_PLATFORM_MACHINE_USER_CLIENT_ID`, and `TAILOR_PLATFORM_MACHINE_USER_CLIENT_SECRET` are set for it, for the solver or `solve.sh`, and for `check.sh`. What it writes lands in the first Git commit, so it must not write the client secret to a file. Its output is not kept, except its end in `failure` when it fails. To hand data to `check.sh`, such as the rows it loaded, write it to `/var/lib/llm-challenge`: the solver cannot read that directory. Say in `prompt.md` that the app is deployed to the workspace in `TAILOR_PLATFORM_WORKSPACE_ID`. The solver starts logged in as the machine user, and a login lasts an hour: `tailor login --machine-user` logs in again.
- To start from a deploy that failed, let `prepare.sh` run it: `cider-press` deploys the previous version from a copy of `/workspace`, loads its rows, runs the real `tailor deploy --yes --json` in `/workspace`, and stops unless the `code` and `context` of its error are the expected ones.
- For another party's system that the app's functions use, let `prepare.sh` deploy a second app that has only tables from a directory in `/var/lib/llm-challenge` with `tailor deploy -c`, and give the solver a client file that works on those tables, as `sweep-staging` does. Do not let the functions call it over HTTP: with an [IP restriction](https://docs.tailor.tech/administration/ip-restriction) on the organization, the Platform answers its own functions with 403. A second app with functions needs `buildOptions.inlineSourcemap: false`, or its errors show the paths of its files. Delete `.tailor/cache`, which holds its code.
- For a second environment, let `prepare.sh` create a second workspace, as `sweep-staging` does: `tailor workspace get --json` gives the region, organization, and folder that `tailor workspace create` needs. The harness deletes only its own workspace, so let `check.sh` delete the second one in `trap ... EXIT`, with `trap 'exit 143' TERM INT` beside it: `timeout` ends a slow check with a signal, and `sh` runs its `EXIT` trap after a signal only when that signal has a trap of its own.
- When the solver may move or rename configs, namespaces, or machine users, let `check.sh` read the rows through the generated GraphQL API: `tailor query` needs all three. A page has 100 rows, or up to 1,000 with `first`.
- When the solver may write a config that needs a variable to load, let `check.sh` run its own CLI calls from a directory with a small config that names only the application, its namespaces, and its machine users, and say in `prompt.md` that these names stay.
- `check.sh` does not run as an agent, so the CLI prints JSON to a solver's script there only with `--json`.
- Let `check.sh` print the time of each step. It must write errors with `>&2`: its output goes to a file, and opening `/dev/stderr` empties that file.
- A check that waits for an executor has to tell a slow solution from a job that the Platform started late. `jobs.mjs` in the `check.sh` of `boat-surveys`, `cider-press`, `costume-hire`, `daifuda-prices`, `depot-sign-in`, `ferry-workspace`, `instrument-repair`, `lido-purchases`, and `sweep-staging` does: it takes the time that a due job waited off the result's time, and prints the jobs with their attempts when a result is late or missing. Copy it, and wait longer than the limit in the prompt.
- When a workflow answers calls, let `check.sh` send a call that failed again, after a look at whether it took effect: a row can be visible a moment before its run waits, and `.resolve()` fails until then.
- To catch an app without a lock, send both calls in the same moment, with no read before them, and use four pairs or more: with one read before each call, 2 of 24 pairs did not collide on an idle app, and one of two in a full run.
- To see what a later change to the app does, as `costume-hire` does with a table, change the copy that `check.sh` works on, after its other checks. Give it its own `node_modules`: through a link, pnpm relinks the packages of `/workspace` to the copy.
- Node decodes Shift_JIS but does not encode it: turn its decoder around, as the `check.sh` of `daifuda-prices` does.
- To act as a person instead of a machine user, sign in through the Built-in IdP's page with `site.mjs` from the `check.sh` of `depot-sign-in`. Nothing documents that page, so sign in to an app of your own in the same run too: when that fails, the run says nothing about the solver. Google, behind the page, stops judging an account's passwords after some failed tries (`TOO_MANY_ATTEMPTS_TRY_LATER`), once after about six in a minute: try seldom, and call the result unclear.
- To check who may use a file, send requests to its path with each machine user's token (`tailor machineuser token <name>`), as `boat-surveys` does. An empty `PUT` stores nothing: the app answers 400 to a caller who may write, and 401, 403, or 404 to the others. Try a 409 or a 5xx again before counting it.
- Set `fileParallelism: false` in the workspace's `vitest.config.ts` when its tests use PGlite: one such test file takes about 1.6 GB, and four at once took 5.3 and 5.4 GB in two tries, in one of which a file failed.
- Fit the problem to these limits, measured while building the problems:
  - `prepare.sh` gets 30 minutes and `check.sh` 15 (`PREPARE_SECONDS` and `CHECK_SECONDS` in `run.ts`).
  - One command-line argument in the container holds at most 128 KiB (131,071 bytes work, 131,072 fail with `E2BIG`): pass long SQL to `tailor query` in a file with `-f`.
  - On a right answer, `check.sh` takes about 1.5 minutes for `cider-press`, 0.7 to 2 for `boat-surveys`, 1 to 5 for `costume-hire` and once 7.5, 2 to 5.5 for `daifuda-prices`, 1 for `depot-sign-in` and for `ferry-workspace`, 5 for `instrument-repair`, 2 to 3.5 for `lido-purchases`, and 2 to 5 for `sweep-staging`, plus one more run of the solver's `pnpm refresh:staging` at its end. It stops waiting for late results after 12 to 14 minutes, so that the other checks still run within its 15.
  - Of 293 executor jobs, 259 started within 2 s, and the slowest after 31 s; a later one took 53 s. In a burst it is worse: 28 jobs that two workspaces got in the same second started one after another over 33 s. Two of them failed with a bare `internal error`, and the Platform does not run a failed job again.
  - An SQL statement that changes 221 rows starts 221 jobs of a record trigger, about two a second: the last one ran after 127 s, and none was lost. The jobs start in another order than the changes. When callers send eight edits of one row at once, each gets a job, but several of them can have the same `oldRecord`: check the number and the new values, not the old ones.
  - Rows inserted with SQL start the executors that a record trigger subscribes to the table: load the rows before those executors are deployed.
  - `tailor data clone` starts no executor, and neither did storing and deleting a file in one try.
  - A schedule can lose its runs for up to a day when its cron changes, or when it is paused and resumed within a minute: four of ten lost all of theirs in one deploy that changed their crons. Start its work with `tailor executor trigger` instead of waiting for it.
  - A file sent with `PUT` can have 95 MB, and 101 MB gets a 413. In a function, `file.download` reads 9 MB and fails for 11 MB, while `file.downloadStream` reads 95 MB.
  - A text column took 1,398,104 characters through the generated GraphQL API and refused 4,194,304. A resolver failed to write 1,600,000. It refused an argument of 1,000,000, and so did a workflow, which took one of 500,000.
  - A function run fails once it uses more than 32 MB (`used 33.3 MB of 32.0 MB limit`): a resolver reads 40,000 rows of four columns in one query, but not 200,000. A workflow job held 200 MB, and gave no answer with 260 MB.
  - A resolver and an executor's `function` stop after 60 seconds, a `jobFunction` and a workflow job after 300.
  - A workflow run that waits goes on with the code of the last deploy: from the start of its main job, with the results of finished jobs kept. The run fails after the answer when a job or wait before its place was added, taken out, or given other arguments, and nothing goes on when its workflow was deleted, while `.resolve()` succeeds in both cases: check the outcome, not the answer of the operation.
  - An SQL `INSERT` of 2,000 rows took about 1.8 s on a table with no indexes and about 4.2 s on `studio-booking`'s `Booking`; its `prepare.sh` sends four statements at a time. One such statement failed once with a bare `internal error` and went through when sent again. So did a resolver that updates eight rows, once in about 30 runs of `costume-hire`, with `Execution timed out after 2 seconds`: send such a call again only when no row changed. The same goes for `failed to fetch from subgraph "tailordb:<namespace>"`, which the generated GraphQL API gave in 5 of about 65 runs on one day and in none before, and for an HTTP 503, which came twice: neither tells whether a write was carried out.
  - A table with a `.default()` or `db.fields.timestamps()` takes a batch insert about 20 times slower than one without: 3,000 rows took 6 to 7 s and 0.3 s. An upsert of 3,000 existing rows took 15 to 21 s there.
  - The Platform sorts text case-insensitively, with spaces counted (`kana Ito`, `Kana mori`, `Kana Mori`, `Kanako Abe`, `Ken Ito`), unlike JavaScript's byte order and Postgres's `en_US`, which skips spaces: choose names whose graded orders agree under each.
  - A generated list query returns rows oldest first, so a check that reads one page sees the rows inserted first.
