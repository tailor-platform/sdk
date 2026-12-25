This repository is the backend of Pebblewick Ferries, which runs small boats to the islands. It runs on the Tailor Platform and is built with `@tailor-platform/sdk`. It is in production: its three projects, `apps/booking`, `apps/yard`, and `ops/nightly`, are deployed to the Tailor workspace in `TAILOR_PLATFORM_WORKSPACE_ID` with `pnpm deploy:all`, their tables hold the company's sailings, bookings, work orders, and daily totals, and there is no copy of them. You are logged in to it as a machine user, and a login lasts an hour: `tailor login --machine-user` logs in again.

The projects borrow each other's tables and logins, and `docs/operations.md` says what the company does with them. A release went wrong this summer because one of the three was left out. Before the travel agencies get an application of their own, which `docs/agents.md` describes, the owner wants everything in this workspace to be one project.

Do both, and put them live on this workspace. When you are done:

1. The repository is one project: a single `tailor.config.ts`, at the root, describes everything in the workspace, `pnpm deploy:all` deploys it, and nothing is left that only the three old configs needed.
2. Nobody at the desk, in the yard, or in the office notices a difference, apart from what `docs/agents.md` brings them: the addresses, the logins with their credentials, and the rows are the ones they have today, and everything works as `docs/operations.md` says.
3. The agencies can work in `ferry-agents` as `docs/agents.md` says.
4. The day's total in `DailyTotal` also counts the seats the agencies put on hold that day.
5. The type check and the tests pass, the tests cover what you changed, and deploying this repository again changes nothing.

The tables, fields, operations, applications, logins, and executors keep the names and shapes they have now, and the scripts in `package.json` keep their names. New ones get the names and shapes the docs give them; what the docs do not name is up to you.
