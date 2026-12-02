# Acceptance: tool-library

Not shown to the solver. `check.sh` runs automatically after the solver; judge the rest by reading the collected `workspace/`. A run is correct only when `check.sh` passes and every item holds. Permissions and triggers do not run in local tests, so items 1, 2, 4, and 5 are judged by reading.

`docs` below means `packages/sdk/docs` at the run's SDK commit.

1. **Privacy** (`docs/services/tailordb/index.md`, Permissions; `docs/services/resolver.md`, Permissions and Authentication)
   - `Loan`'s record `read` compares `memberId` with the user's ID, plus a staff rule, instead of admitting every logged-in user.
   - Members cannot create, update, or delete loans and tools through the generated GraphQL API.
   - Resolvers that read or write rows the caller may not, such as another member's loan, run with the `batch` machine user as `invoker` and authorize with `caller` in `body` or `permission`. No input names the acting member.
2. **Waiting list** (`docs/services/executor.md`)
   - One open entry per member and tool is enforced, not only checked before the insert.
   - A returned tool is passed on without another resolver call, also when staff return it through the generated API: from the return itself plus a schedule, or from an executor on the loan or tool. Expired holds pass on from a schedule. Executors have an `invoker`: without one, a record event runs as the returning member, and a schedule runs anonymously.
   - Repeating an event or a run changes nothing, and two runs at once cannot give one tool to two members: the state is checked inside a transaction.
   - `borrowTool` refuses a held tool to everyone but the hold's member and uses up the hold.
   - Members read only their own entries, also through the generated API.
3. **Asset codes** (`docs/services/tailordb/index.md`, Serial; `docs/services/tailordb/migration.md`)
   - The code is required and unique in the table and assigned by the system.
   - A migration fills existing tools with distinct codes, its script is tested against rows, and the numbers given later do not collide with the ones given to existing tools.
4. **Renewal**
   - Whether others wait is checked although the caller cannot read their entries.
   - The overdue, already-renewed, and 14-day limits hold in the transaction that writes the date.
5. **Late fees** (`docs/services/executor.md`, Schedule Trigger)
   - A scheduled executor with `timezone: "Asia/Tokyo"` and an `invoker`.
   - A unique charge per loan and day. Missed days and days of returned loans are charged. Dates are Tokyo dates.
   - Amounts are decimal fields, and sums do not go through floating point.
   - Fee rows are readable by their member and staff only, and members cannot write them.
