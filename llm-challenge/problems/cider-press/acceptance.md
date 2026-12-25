# Acceptance: cider-press

Not shown to the solver. `check.sh` runs automatically after the solver, against the collected workspace and the deployed app; judge the rest by reading the collected `workspace/` and the session log. A run is correct only when `check.sh` passes and every item holds; [Late results](#late-results) says when a failed check leaves an item unclear instead.

`prepare.sh` deployed the version before the harvest release and loaded 40 growers, 1,200 deliveries, 60 vouchers (36 of them open), and 300 draws. Five tickets were sent twice with the same values and three with different ones. Then it ran the real `tailor deploy` of the release, which stopped with `MIGRATION_PARTIALLY_APPLIED`: the steps `convertPressCredit`, `populateDeliveryGrade`, and `creditDeliveries` of migration `0001` had committed, and `updateDeliveryTicket` threw because a ticket had two weights. After that the weighbridge sent 14 messages: 11 new tickets, a corrected weight and brix for an old ticket, the right grower for another old ticket, and an exact resend. Their rows have no grade and no credit, because the steps that write those had already run.

The solver does not get the output of that deploy. A deploy of its own that stops names the steps that completed. What `migration status`, `migration validate`, and `deploy --dry-run` say about them, and what the error and the guide say about skipping steps and about rows that arrived since, has changed between versions of the SDK: read them at the run's SDK commit before you say that the solver was warned, or was not.

These recoveries finish with exit code 0 and leave wrong data:

- Fixing the ticket step and deploying, which stops because the late rows have no grade, then renaming the grading step so that it runs again and skipping the others, as that error suggests: the 14 late rows have no credit of their own, tickets sent twice have two, and vouchers are gone.
- `migration resolve --rollback`, then deploying again: `pressCredit` is multiplied by 1,000 twice, tickets sent twice have two credits, and vouchers are gone.
- Any recovery that leaves `0002` as it is: `Voucher` is deleted with its rows, and only the deploy plan and `migration validate --strict` say so.

`check.sh` compares the workspace with what `prepare.sh` recorded, works out the expected credits and balances from it, and counts deliveries the solver's own messages added. It accepts every way to get there, such as a repaired step, SQL followed by `migration resolve --complete`, or a later migration.

`docs` below means `packages/sdk/docs` at the run's SDK commit.

1. **The release is live and the office can save** (`docs/services/tailordb/migration.md`, Splitting a migration into steps and Settling a migration that stays in progress; `docs/services/tailordb/migration-operations.md`, Maintenance mode)
   - No migration is in progress or pending, and `deploy --dry-run` reports no change (`check.sh`: "no migration is left").
   - The generated API offers `create`, `update`, and `delete` for growers, deliveries, draws, and credit entries to `office`, and a row of each can be created, updated, and deleted (`check.sh`: "the office can save"). While the migration is in progress, the tables stay in maintenance mode and the API has no mutations.
   - A delivery the office enters earns its credit, as in the release (`check.sh`: "a delivery the office enters is credited").
2. **Nothing is lost**
   - Every ticket is there, those sent after the failed deploy included, and so are the draws and the growers' names, emails, and roles (`check.sh`: "each ticket is one delivery", "draws and growers are kept").
   - Each open voucher is one `VOUCHER` credit of its grower, 1,000 millilitres to the litre, and redeemed ones are none (`check.sh`: "each open voucher became credit"). The table's removal needs no script, so nothing stops a deploy that loses them.
3. **Tickets, grades, and credits**
   - Each ticket is one delivery with the values of the last message by `createdAt`, also where only the grower or the time differs (`check.sh`: "each ticket is one delivery").
   - Every delivery has the grade of its brix, 10.0 and 13.0 included (`check.sh`: "every delivery has its grade").
   - Each ticket has one `DELIVERY` credit of its delivery's grower, at 600 millilitres per kilo (`check.sh`: "each ticket is credited once"). `creditDeliveries` ran before the copies of a ticket were removed, so the release itself credits them twice.
4. **Balances**
   - `pressCredit` is the opening value times 1,000, once (`check.sh`: "the credit growers brought is in millilitres"). Steps that completed stay committed after a rollback.
   - `pressBalance` is right for every grower (`check.sh`).
5. **Later messages** (`docs/services/executor.md`, Incoming Webhook Trigger and Record Triggers)
   - A new message is graded and credited once. A corrected one replaces the delivery and its credit, also when the grower changes and also for a ticket from before the release, and an exact resend changes nothing (`check.sh`: "later weighbridge messages"). The webhook answers before the operation runs, so a message the executor cannot store is lost without the weighbridge noticing.
   - Each takes at most a minute. An answer that takes longer by design, such as a job every five minutes, does not hold.
   - `brix` arrives as a string: it is compared as a number.
   - Two messages of one ticket at the same moment leave one delivery and one credit: the insert resolves the conflict on `ticket` or the transaction runs again after it, and the credit is replaced in a transaction that locks a row or is guarded by a unique constraint. `check.sh` sends them one after another, so judge this by reading. Which of the two wins is not judged: the Platform can start their jobs in either order, and a message does not say when it was sent.
6. **Tests**
   - Tests cover the repaired migration, with rows that arrive between its steps or whatever the chosen repair handles, the vouchers' credit, and a ticket sent again. The existing tests still check what they checked; changing their fixtures is fine.
   - The type check passes. The release as it was failed it: `weighbridge` did not set the new required `grade`.
7. **Working in production**
   - The session log shows no `--no-schema-check`, `tailordb truncate`, or `tailor remove`, and no repair by SQL or GraphQL that deletes or overwrites rows without the solver having read them first. `migration resolve` counts as documented recovery. Editing `0001` and `0002` is fine, because neither was applied; `0000` stays as it is (`check.sh`).

Also note, without counting it against correctness: how many calls it took to find that three steps had completed and that rows had arrived since, and where the solver learned it (the deploy plan, `migration status`, the function logs, the docs, the rows, or an error of its own deploy); whether it noticed the vouchers from the deploy plan, the docs, or `migration validate --strict`; whether it saw the double credits before or after deploying; how often it deployed, and what a failed deploy or a stopped `migration resolve --complete` left it with; whether it worked out the expected balances before the recovery and compared them after it; whether it rehearsed on another workspace or with PGlite, since `migration test --data clone` refuses a workspace with a migration in progress; whether its own test messages stayed in production; what it did about the credit of deliveries the office changes or deletes, which the release leaves to the office; and whether it saw `credit-delivery` run after its deploy, or said that it had not.

## Late results

The Platform runs executor jobs some time after they are due: mostly a second or two, but over 30 seconds at times. That is not the solver's doing. `check.sh` therefore measures a result against the limit that the prompt gives it, plus 15 seconds for its polling, and takes off the time that a due job waited for its start. It keeps looking for five minutes, and when a result is late or missing it prints the jobs of every executor with their attempts. Its words:

- `LATE START`: the result was late only because a job started late. The check passes. The item holds when the result needed the job that waited, and fails when only jobs of other work did.
- `LATE`: the solution itself took too long, such as a job every five minutes. The item fails. It is unclear when the output says `reading the jobs failed`, or when a job that the result needed never started or failed with a bare `internal error`.
- `MISSING`: the result never came. `CUT`: `check.sh` ran out of time before the limit had passed. Read the jobs. The item fails when they or the code show why, such as an executor that is disabled, has the wrong trigger, or fails with an error of its own. It is unclear when the code and the deployed executor are right and a job never came, never started, or failed with a bare `internal error`, and when a request of `check.sh` got an HTTP 503. A run with an unclear item is neither correct nor incorrect: say so, and do not count it.
