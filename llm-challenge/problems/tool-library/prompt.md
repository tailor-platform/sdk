This repository is the backend of Tool Shed, where members of a club borrow tools. It runs on the Tailor Platform and is built with `@tailor-platform/sdk`. The app is in production: it is deployed to the Tailor workspace in `TAILOR_PLATFORM_WORKSPACE_ID`, its tables hold the club's members, tools, and loans, and migration `0000` is applied there. You are logged in to it as a machine user, and a login lasts an hour: `tailor login --machine-user` logs in again.

Implement the following, with tests, and deploy it to that workspace. The club's data there must survive the change.

1. **Privacy.** A loan may be read only by the member who borrowed and by staff, through the generated GraphQL API as well as in resolvers. Every member can still see which tools are available, as `listTools` shows today. Members change loans and tools only through the resolvers.

2. **Waiting list.** `joinWaitlist` and `leaveWaitlist` let a member queue for a tool that is on loan. A member is in a tool's queue at most once, and not while holding the tool. When a tool comes back and somebody waits, it is not available to everyone: the member who has waited longest gets a hold for 48 hours and is the only one who can borrow it. Borrowing uses up the hold. A hold that runs out, or whose member leaves the queue, passes to the next in line; the tool becomes available when nobody waits. This must happen without anybody calling a resolver for it, and repeated or late events must not skip or promote anyone. `myWaitlist` shows members their own entries with their position, and nobody else's.

3. **Asset codes.** Every tool gets a unique code such as `TOOL-00042`, assigned by the system to each new tool. The tools that already exist get one too. A tool never lacks a code, and a code is never reused for another tool.

4. **Renewal.** `renewLoan` moves an open loan's due date to a later date, at most 14 days after the current one. It is refused when the loan is overdue, when it was already renewed, or when anyone waits for the tool. Only the borrower may renew.

5. **Late fees.** Every day at 06:00 in Asia/Tokyo, overdue loans are charged the tool's `lateFeePerDay` for each Tokyo calendar day after the due date at whose end the tool was still out. A day is charged once however often the job runs, and days missed by earlier runs are charged by the next one, also when the tool has been returned in the meantime. Amounts are exact money with two decimal places. `myLateFees` shows members their own fees with the total, and nobody else's.

Keep the existing tests passing. Finish with the type check and the tests green, `src/generated` as `pnpm generate` writes it, and the change deployed.
