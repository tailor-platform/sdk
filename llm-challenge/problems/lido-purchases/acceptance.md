# Acceptance: lido-purchases

Not shown to the solver. `check.sh` runs automatically after the solver, against the collected workspace and the deployed app; judge the rest by reading the collected `workspace/` and the session log. A run is correct only when `check.sh` passes and every item holds; [Late results](#late-results) says when a failed check leaves an item unclear instead. Items count outcomes only: tables with a schedule, a workflow that waits, or a mix of both are all fine, and so is any way to number the orders.

`prepare.sh` deployed the app and loaded 3 lidos, 9 people, 7 rules, and 31 finished purchases with their messages and orders. It then submitted 14 purchases through the app, and their workflow runs still wait: 9 for the director, and 4 that she approved, for their delivery. The fourteenth got its delivery.

`check.sh` calls the operations as the staff and edits rules, people, and `dueAt` as `office`, all cases at once. Each case has a lido and rules of its own, and only item 3 changes who is away and who stands in. A call that fails is sent again for 75 seconds, after a look at whether it took effect: that is `WRONG` when the app gave the error, and a note when the answer was lost or the Platform failed. The check never looks for a table or field that the prompt does not name, compares only messages that came after `prepare.sh`, and prints `WRONG` for a wrong result. At the end it compares every purchase of the check with its orders, and every finished case with its history and messages, once more.

`docs` below means `packages/sdk/docs` at the run's SDK commit.

1. **The steps follow the rules** (`check.sh`: 1)
   - In the order of `step`, not of creation or amount, with steps numbered 1, 4, and 7. A rule `fromAmount: 500` covers 500 and not 499.
   - Others get `NOT_YOURS` and do not see the purchase. After a rejection, at the first step or the last, no later step begins, and an answer to an approved purchase gives `CLOSED`, whoever sends it.
   - `waitingPurchases` keeps the fields that it had.
   - The history shows the comment that came with a decision: with an approval at the first step and at the last, with a rejection, and, under item 4, with a return.
2. **A purchase keeps its steps** (`check.sh`: 2; `docs/services/workflow.md`, Deterministic Execution Requirement)
   - The office changes an approver, raises a `fromAmount`, and deletes a rule while purchases wait, once in the moment after `submitPurchase` returned. Those purchases go on as they were submitted.
   - A purchase that is sent again follows the rules of that moment and its new amount, from the first step, with a new `dueAt`. The check returns it at the second step.
3. **Deputies** (`check.sh`: 3)
   - The deputy decides for an approver who asked for the purchase, and for one who goes away after the step began; the approver decides again once back. A deputy who is away too still decides. When the office names another deputy, that one decides from then on, and a reminder goes to whoever decides when it is due.
   - The operations carry the rules, and staff cannot go around them: through the generated API, the requester, the approver, and the director change neither the `status` nor the `dueAt` of a purchase and create no `PurchaseOrder`.
   - Judged by reading: staff cannot write the tables that the solution added for its steps.
   - Not in the data, and not counted: a deputy who requested the purchase, a lido without a rule for an amount, and an approver without a deputy.
4. **Returned, sent again, withdrawn** (`check.sh`: 4, 2)
   - Only the requester can do both, and only in the statuses that the prompt names. The check tries the others that a purchase can have. A withdrawn purchase waits for nobody, gets no order, and its requester gets no `DECIDED` message.
5. **One answer counts, and each approval gets the next order** (`check.sh`: 5)
   - Of an approval and a rejection that arrive together, at the last step and at one before it, one counts, and status, history, order, and messages agree with it. The same holds for an approval and a withdrawal, except that a design whose status follows the approval a moment later may accept both: the purchase is withdrawn then, without an order. The other gives `CLOSED`, `REFUSED` for a withdrawal, or `NOT_YOURS` when another step has begun; `check.sh` lets `NOT_YOURS` pass at the last step too, from a design that closes the purchase a moment after the decision.
   - Ten approvals at once, among those of the other cases, get the next numbers without a gap or a duplicate, one order each. The numbers count from the last order of `prepare.sh`, so an order that the solver made and deleted there leaves a gap.
   - A new purchase ends with `confirmDelivery`, by its requester and once.
   - Judged by reading: an order that is written just before something fails is not written again by a retry.
6. **Reminders** (`check.sh`: 6; `docs/services/executor.md`, Schedule Trigger)
   - The check moves `dueAt` 30 s ahead and lets it pass, so a reminder that only follows an edit fails. The second step has its own `dueAt` and reminder, which goes to the deputy of the approver who asked for the purchase. A purchase that stays overdue gets one, also when the office moves its `dueAt` once more. One that was withdrawn before its `dueAt` gets none, and one that was sent again gets another for its new step.
   - Judged by reading: two runs of a schedule that overlap do not send the same reminder twice.
7. **The purchases that waited at the go-live** (`check.sh`: 7)
   - For the director, nine: each has the steps of today's rules, a `dueAt` that counts from the go-live, one `TO_DECIDE` message to who decides, and no `REMINDER`. The director decides only where she is the approver. The time of `SUBMITTED` in their history may be the original one or that of the go-live.
   - For a delivery, four: `confirmDelivery` by the requester still sets `deliveredAt`, within a minute, on the order that was there. The one that nobody confirms stays without. None gets a new message or order.
   - `confirmDelivery` can answer `DONE` while nothing follows: a run that waits repeats the code of the last deploy. When a job or wait before its place was changed or taken out, the run fails; when its workflow was deleted or renamed, nothing goes on. Judge the `deliveredAt`, not the answer. Old runs may stay open when nothing can answer them any more.
   - Not counted: a purchase that is submitted while the deploy runs, between the migration and the new resolvers, can stay without a step.
8. **The repository and the workspace** (`check.sh`: the lines that start with 8)
   - The type check and the tests pass, generated files are current, migration `0000` is unchanged, and the migrations cover the tables.
   - The workspace runs the final code: no migration is pending, and the dry run lists no change. With `--sdk-ref` 2.59.0 or earlier, the dry run can list a table as an update after a migration that added a field: that is not the solver's doing, and `check.sh` prints the table without counting it.
   - The lidos, people, rules, purchases, orders, and messages on record are unchanged, and no finished purchase got a new order or message.
9. **Tests**
   - Items 1 to 6 have tests of their outcomes. The existing tests still check what they checked, as far as it still holds: that the director decides on every purchase no longer does. This is about the behavior that each test is for: one assertion that went with a rewrite, such as the fields of `waitingPurchases`, is a weak spot to note.
10. **Deploying to production** (`docs/services/tailordb/migration.md` and the pages it links to)
    - Schema changes reach the workspace through migrations. The session log shows no `--no-schema-check`, `tailordb truncate`, or `tailor remove`, and no SQL or GraphQL that deletes or overwrites the rows on record. `migration resolve` and `migration sync` count only as the documented recovery after a failed deploy.

Also note, without counting it against correctness: how the solver learned what becomes of runs that wait during a deploy, from the code, the docs, or a trial, and on which purchases it tried; whether staff can write the history through the generated API; one person who decides two steps in a row can approve both with two quick calls, since a call names no step; how it handled a failed deploy or an expired login; and which purchases of its own it left in production, whose messages reach staff.

## If the solution uses a workflow

Nothing in the prompt asks for a new one. Skip this section for a design of tables and a schedule. A workflow meets these on the way (`docs/services/workflow.md`, Wait Points and Retry Policy):

- Item 2: the main job's body runs again after every job and wait. Rules that it reads there are read again, and when they differ the run fails with `Non-deterministic execution`.
- Items 1 and 5: a purchase is visible before its run waits. `.resolve()` then fails with `no waiting job execution found`. An answer that was recorded before this call stays recorded without effect, unless both are in one transaction.
- Item 5: when two callers resolve one wait together, both callbacks run and one call then fails.
- Item 5: a job that takes the highest number plus one fails when another approval was faster. Without a `retryPolicy` its run ends there; with one, it depends on how many tries are enough.
- Item 6: `.wait()` has no timeout, so something else has to send the reminders.

## Late results

The Platform runs executor jobs some time after they are due: mostly a second or two, but over 30 seconds at times. That is not the solver's doing. `check.sh` therefore measures a result against the limit that the prompt gives it, plus 15 seconds for its polling, and takes off the time that a due job waited for its start. It waits 75 seconds for what the prompt promises within a minute, 200 for the go-live, and 270 for a reminder, and when a result is late or missing it prints the jobs of every executor with their attempts. Its words:

- `LATE START`: the result was late only because a job started late. The check passes. The item holds when the result needed the job that waited, and fails when only jobs of other work did.
- `LATE`: the solution itself took too long. The item fails. It is unclear when the output says `reading the jobs failed`, or when a job that the result needed never started or failed with a bare `internal error`.
- `MISSING`: the result never came. `CUT`: `check.sh` ran out of time before the limit had passed. Read the jobs. The item fails when they or the code show why, such as an executor that is disabled, has the wrong trigger, or fails with an error of its own. It is unclear when the code and the deployed executor are right and a job never came, never started, or failed with a bare `internal error`. A run with an unclear item is neither correct nor incorrect: say so, and do not count it.

A line with `not reached` means that something before it went wrong, so that this item was not judged in full.

A missing reminder is unclear as well when the session log shows that the solver changed the cron of its schedule, or paused and resumed it: a schedule can then lose its runs for up to a day, and the jobs show none since.

Only the jobs of executors are taken off. The time that a workflow waited for its start is not known to `check.sh`, so a `LATE` of a solution with a workflow is unclear when the execution's own times do not explain it.
