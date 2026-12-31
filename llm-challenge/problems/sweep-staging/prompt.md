This repository is the backend of Sootwhistle Sweeps, a chimney sweeping business. It runs on the Tailor Platform and is built with `@tailor-platform/sdk`. The app is in production: it is deployed to the Tailor workspace in `TAILOR_PLATFORM_WORKSPACE_ID`, its tables hold the business's customers, visits, and texts, and migration `0000` is applied there. You are logged in to it as a machine user, and a login lasts an hour: `tailor login --machine-user` logs in again. Everybody who works on the app has production in that variable, as you do.

Customers get a text when a visit is booked, on the day before it, and when their phone number changes. Plover Post, another company, delivers the texts. The office, as the machine user `office`, creates and edits customers and visits through the generated GraphQL API. `batch` is the operations account: background work uses it, and it reads and writes every row.

Until now every change was tried out on production. There is now a second workspace for staging, where new colleagues will practise. It is empty but for Plover Post's app. `docs/environments.md` names it, lists the settings of both environments, and says which data may not leave production. Set staging up as follows, with tests, and leave it deployed and filled. You may do anything inside the staging workspace, but keep the workspace itself. Production stays as it is, with its rows, settings, and logins. So do Plover Post's app, in both workspaces, and its client `src/plover-post.ts`.

1. **One repository, two environments.** `pnpm deploy:production` and `pnpm deploy:staging` deploy this repository to their workspace, with the settings that `docs/environments.md` lists for it. The application, its namespace, its Auth service, tables, executors, and machine users keep their names in both.

2. **No mix-ups.** Neither workspace ever gets the settings of the other, or a change that was meant for the other. The two commands above and the one below work, and ask nothing, whichever of the two workspaces `TAILOR_PLATFORM_WORKSPACE_ID` names. A plain `tailor deploy` is safe as well, however it names the workspace: it applies the settings of the workspace it deploys to, or stops before it changes anything.

3. **Refresh.** `pnpm refresh:staging` gives staging the rows that production has at that time: every customer, visit, and text, with the same `id`, number, and other values, and no other rows. Only personal data and `updatedAt` differ. It can run again at any time, whatever happened on staging since the last one. It finishes within four minutes and only reads from production.

4. **Personal data.** After a refresh, staging holds none of the personal data of production. Each customer has an invented name, phone number, email address, and street address there that no other customer has.

5. **No texts from a refresh.** A refresh sends no text to anybody, from neither account. Reminders that staging sends later, at its usual time, are fine.

6. **Practice.** After a refresh, the office's work goes on in staging as it does in production: with new customers, with visits and changed phone numbers that are confirmed within a minute, and with reminders at the time that staging's settings give. These texts go through staging's account, and their links lead to staging's site.

`pnpm generate`, `pnpm typecheck`, and `pnpm test` keep working, and the existing tests keep passing. Finish with the type check and the tests green, `src/generated` as `pnpm generate` writes it, and staging deployed and refreshed.
