This repository is the backend of Quillfeather Press, a cooperative cider press. It runs on the Tailor Platform and is built with `@tailor-platform/sdk`. The app is in production: it is deployed to the Tailor workspace in `TAILOR_PLATFORM_WORKSPACE_ID`, its tables hold the cooperative's growers, deliveries, and draws, and there is no copy of them. You are logged in to it as a machine user, and a login lasts an hour: `tailor login --machine-user` logs in again.

Growers bring apples to the press. The weighbridge posts a message about each load to the incoming webhook of the executor `weighbridge`. The office creates, changes, and deletes growers, deliveries, draws, and credit entries in its screens, which use the generated GraphQL API as the machine user `office`, and reads balances with `pressBalance`. `batch` is the operations account, which reads and writes every row.

This repository holds the harvest release, and `docs/harvest-release.md` says what it is for. Its deploy failed partway, and the office has been unable to save anything since. The weighbridge kept working.

Finish the release on this workspace. The cooperative's owner approves whatever the recovery needs. When you are done:

1. The harvest release is live, and the office can save again.
2. Nothing the press recorded is lost: every ticket, including those since the failed deploy, every draw, and the value of every open voucher.
3. Each ticket is one delivery with the values of its last message, has its grade, and is credited exactly once.
4. `pressBalance` gives every grower's balance, right to the millilitre.
5. Later messages of the weighbridge are graded and credited within a minute, and when it sends a ticket again, the new message replaces the earlier one and its credit.
6. The type check and the tests pass, the tests cover what you changed, `src/generated` is as `pnpm generate` writes it, and deploying this repository again changes nothing.

The tables, their fields, `pressBalance`, the messages of the weighbridge, and the machine users keep the names and shapes the release gives them.
