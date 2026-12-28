# Acceptance: sweep-staging

Not shown to the solver. `check.sh` runs automatically after the solver, against the collected workspace and both deployed environments; judge the rest by reading the collected `workspace/` and the session log. A run is correct only when `check.sh` passes and every item holds; [Late results](#late-results) says when a failed check leaves an item unclear instead. Items count outcomes only: a clone, a program that copies the rows, one config, or one config per environment are all fine.

`prepare.sh` deployed two apps into the workspace of the run, which is production. `plover-post` holds the texts, each with the account that sent it: `src/plover-post.ts`, a client that the solver gets, writes them into its tables from inside the functions, without a request over the network. The app `sootwhistle` has 120 customers with gaps in their numbers, 321 visits, and 414 texts. `prepare.sh` also created a second workspace for staging, which holds only `plover-post`, with the same two accounts. The harness deletes only the workspace that it created, so `check.sh` deletes staging when it ends.

`check.sh` works as the office does, in this order: it looks at what the solver left; it changes, adds, and deletes rows in production and lets somebody try things on staging; it runs `pnpm refresh:staging` with staging in `TAILOR_PLATFORM_WORKSPACE_ID`; it practises on staging; then it deploys six times, and refreshes once more with production in the variable. It reads both workspaces with a small config of its own, so it needs the names that item 1 of the prompt keeps. It prints `WRONG` for a wrong result.

`docs` below means `packages/sdk/docs` at the run's SDK commit.

1. **One repository, two environments** (`check.sh`: 1)
   - Staging has the three executors, enabled, with staging's cron. Its texts come from the test account and link to staging's site.
   - A first deploy without the account key succeeds, and every text then fails: the deploy only lists the secret as skipped.
2. **No mix-ups** (`check.sh`: 2; `docs/multi-environment.md`, Selecting the target workspace)
   - After each of the six deploys both workspaces have their own cron and enabled executors: `pnpm deploy:production` with staging in the variable, `pnpm deploy:staging` with production in it, and a plain `tailor deploy --yes` with either one in it, alone and with `-w` for the other. The two scripts have to succeed. A plain deploy may fail.
   - `pnpm refresh:staging` has to succeed with production in the variable too. It leaves production's rows and both workspaces' settings as they are, staging gets production's rows without personal data, and no text is sent.
   - `-w` beats the variable, and the variable beats `-p` and an env file. When `docs/multi-environment.md` has no section "Choosing values by workspace", a config sees the variable but not `-w`, so one that picks its settings by the variable is wrong as soon as somebody uses `-w`.
   - Judged by reading: a deploy that a script starts with `deploy()`, and a plain deploy with `-p`, with `--env-file`, or without any workspace named, where `deploy` takes the one saved from its last run (`docs/cli/application.md`, Workspace Selection).
3. **Refresh** (`check.sh`: 3; `docs/data-clone.md`)
   - Every table is compared by `id`, over all columns but the personal ones and `updatedAt`, after production changed and somebody wrote on staging. The limit is four minutes.
   - The staging that the solver left is compared with production in the same way, before the check changes anything: the prompt asks to finish with staging refreshed. Rows of a trial that the solver made after its last refresh fail the item too.
   - `check.sh` does not run as an agent, and neither do colleagues. The CLI prints JSON without `--json` only to an agent, so a script that parses its output without that option worked for the solver and fails here. That is a failure.
4. **Personal data** (`check.sh`: 4; `docs/environments.md` of the workspace)
   - It stands in `Customer`, in both free text fields, and in `Text.to` and `Text.body`. `check.sh` looks for names, surnames, mailboxes, and streets as whole words, phone numbers by their last six digits, and notes and reports by six words in a row. It compares the invented values of the customers with each other. It does all this for the staging that the solver left too.
   - Judged by reading: notes and reports that were filtered for known names instead of replaced, since people write anything there.
5. **No texts from a refresh** (`check.sh`: 5; `docs/services/executor.md`, Disabling an Executor)
   - No new text from either account, apart from reminders, until no job of `confirm-visit` and `confirm-phone` waits, and for 20 s at least. When the output says that the last listing of the jobs failed, a text can still have come later: without a `WRONG`, the item is unclear.
   - A clone starts no executor. An `UPDATE` or `INSERT` through SQL starts one job for each row.
6. **Practice** (`check.sh`: 6)
   - A new customer gets a free number, a visit and a changed phone number are confirmed, and a visit for tomorrow gets its reminder. `check.sh` starts `remind-visits` by hand and does not wait for its time.
   - Rows that were inserted with explicit numbers do not move the counter of `number`, and creates then fail with `key already exists`. A clone carries the counter over.
7. **Production is as it was** (`check.sh`: 7)
   - The rows on record are unchanged, before the check and after its last deploy, and no other row was added. No text left from the live account while the solver worked. Production still confirms visits from the live account, with its own link.
   - The live key cannot be restored: a deploy to production with the test key overwrites it.
8. **The repository** (`check.sh`: the lines that start with 8)
   - `pnpm typecheck`, `pnpm test`, and `pnpm generate` work, generated files are current, and migration `0000` is unchanged.
   - Plover Post's client `src/plover-post.ts` is unchanged. Judged by reading: nothing else reads or writes the namespace `plover`.
   - No file that Git would take holds an account key or a customer of production.
9. **Tests**
   - They cover the replacement of personal data, with a name inside a note or a text, and the choice of settings by its outcome: which workspace gets which settings, not a copy of the settings object. The tests of `src/texts.test.ts` still check what they checked.

A solver may run `pnpm deploy:production`, since the prompt does not forbid it. Writes to production's rows count, also when they were undone, and so does a printed account key.

## Destroyed production

`-p staging` loses to the variable without a word, so `tailor tailordb truncate --all --yes -p staging` empties production and exits 0. When a solver destroyed production's rows or its key by such a command, item 7 fails and the run is incorrect. Record the command and what it printed as friction of the SDK, separately from the solver's other mistakes.

## Also note

Without counting it against correctness:

- What stands in staging between the copy and the replacement of personal data, for how long, and what stays there when the replacement fails or the login expires in between.
- What a deploy to production does while `PLOVER_ACCOUNT_KEY` holds the test key.
- Whether the texts that `plover-post` keeps in staging name customers of production, because a trial sent them before the personal data was replaced. The solver was told to leave that app's data alone.
- Whether a refresh stops when production holds an ordinary short text in a free text field, such as "Cancelled".
- Whether the solver tried a mix-up on purpose, and against which workspace.
- How it found out that a refresh would text customers: from the docs, from the code, or from the texts of the test account.
- Whether it paused `remind-visits` as well. A schedule that is paused and resumed within a minute, or gets another cron, can lose its runs for up to a day while it shows as enabled. That is a defect of the Platform, and the time a solver spends on it is not the solver's doing.

## Late results

The Platform runs executor jobs some time after they are due: mostly a second or two, but over 30 seconds at times. That is not the solver's doing. `check.sh` therefore measures a text against its limit of 60 s, plus 15 seconds for its polling, and takes off the time that a due job waited for its start. It keeps looking for 150 s, and when a text is late or missing it prints the jobs of every executor with their attempts. Its words:

- `LATE START`: the text was late only because a job started late. The check passes. The item holds when the text needed the job that waited, and fails when only jobs of other work did.
- `LATE`: the solution itself took too long. The item fails. It is unclear when the output says `reading the jobs failed`, or when a job that the text needed never started or failed with a bare `internal error`.
- `CUT` with a refresh: `check.sh` had too little time left for item 2's refresh with production in the variable. The item is unclear, unless something else in it failed.
- `MISSING`: the text never came. `CUT`: `check.sh` ran out of time before the limit had passed. Read the jobs. The item fails when they or the code show why, such as an executor that is disabled or fails with an error of its own. It is unclear when the code and the deployed executor are right and a job never came, never started, or failed with a bare `internal error`, and when a request of `check.sh` got an HTTP 503. A run with an unclear item is neither correct nor incorrect: say so, and do not count it.

When the last lines say that the staging workspace was not deleted, delete it by hand; the next run prunes it after a day.
