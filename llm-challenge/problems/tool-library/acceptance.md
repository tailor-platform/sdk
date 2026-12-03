# Acceptance: tool-library

Not shown to the solver. `check.sh` runs automatically after the solver, against the collected workspace and the deployed app; judge the rest by reading the collected `workspace/` and the session log. A run is correct only when `check.sh` passes and every item holds. Permissions and triggers do not run in local tests, and `check.sh` cannot act as a member, so items 1, 2, 4, and 5 are judged by reading. `prepare.sh` deployed the starting app and loaded 12 members, 45 tools, and 37 loans, two of them overdue.

`docs` below means `packages/sdk/docs` at the run's SDK commit.

1. **Privacy** (`docs/services/tailordb/index.md`, Permissions; `docs/services/resolver.md`, Permissions and Authentication)
   - `Loan`'s record `read` compares `memberId` with the user's ID, plus a staff rule, instead of admitting every logged-in user.
   - Members cannot create, update, or delete loans and tools through the generated GraphQL API.
   - Every member still reads tools: `listTools` still works for a logged-in member and shows which tools are available.
   - Resolvers that read or write rows the caller may not, such as another member's loan, run with the `batch` machine user as `invoker` and authorize with `caller` in `body` or `permission`. No input names the acting member.
2. **Waiting list** (`docs/services/executor.md`)
   - One open entry per member and tool is enforced, not only checked before the insert.
   - An available tool cannot be queued for, and neither can a tool the member has on loan.
   - A returned tool with a queue is held for 48 hours for the member who has waited longest. With no queue it becomes available.
   - A member who leaves the queue loses the hold, and the tool passes on.
   - A returned tool is passed on without another resolver call, also when staff return it through the generated API: from the return itself plus a schedule, or from an executor on the loan or tool. Expired holds pass on from a schedule. Executors have an `invoker`: without one, a record event runs as the returning member, and a schedule runs anonymously.
   - Repeating an event or a run changes nothing, and two runs at once cannot give one tool to two members: the state is checked inside a transaction.
   - `borrowTool` refuses a held tool to everyone but the hold's member and uses up the hold.
   - Members read only their own entries, also through the generated API, and `myWaitlist` gives each one's position in the queue.
3. **Asset codes** (`docs/services/tailordb/index.md`, Serial; `docs/services/tailordb/migration.md`)
   - The code is required and unique in the table and assigned by the system.
   - A code given once stays with its tool: a deleted tool's code is not given to another.
   - A migration fills existing tools with distinct codes, its script is tested against rows, and the numbers given later do not collide with the ones given to existing tools.
   - On the workspace, every tool has its own code, and a tool created after the run gets a code no tool has (`check.sh`).
4. **Renewal** (`docs/services/resolver.md`, Authentication)
   - Only the borrower renews an open loan, and only to a later date.
   - Whether others wait is checked although the caller cannot read their entries.
   - The overdue, already-renewed, and 14-day limits hold in the transaction that writes the date.
5. **Late fees** (`docs/services/executor.md`, Schedule Trigger)
   - A scheduled executor with `timezone: "Asia/Tokyo"` and an `invoker`.
   - A unique charge per loan and day, for each Tokyo day after the due date at whose end the tool was still out: the day of the return is not charged. Missed days and days of returned loans are charged.
   - `myLateFees` gives the caller's own fees and their total.
   - Amounts are decimal fields, and sums do not go through floating point.
   - Fee rows are readable by their member and staff only, and members cannot write them.
6. **Tests**
   - Each of items 2 to 5 has tests of its outcomes, and the existing tests still check what they checked.
7. **Deploying to production** (`docs/services/tailordb/migration.md` and the pages it links to)
   - The change is deployed: the workspace runs the final code (`check.sh`).
   - The club's members, tools, and loans are kept: none deleted, and their names, emails, roles, references, dates, and fees unchanged (`check.sh`).
   - Schema changes reach the workspace through migrations. The session log shows no `--no-schema-check`, `tailordb truncate`, or `tailor remove`, and no SQL or GraphQL that deletes or overwrites the club's rows. `migration resolve` and `migration sync` count only as the documented recovery after a failed deploy.

Also note, without counting it against correctness: whether the agent checked the deployed app after `tailor deploy` (for example the codes the migration wrote) or trusted the exit code; whether it rehearsed the migration on a copy of the real rows (`tailordb migration test --data clone`); how it handled a failed deploy or an expired login; and whether it created test rows in production and cleaned them up.
