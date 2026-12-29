This repository is the backend of Pellworth Lidos, which runs open-air swimming pools. It runs on the Tailor Platform and is built with `@tailor-platform/sdk`. The app is in production: it is deployed to the Tailor workspace in `TAILOR_PLATFORM_WORKSPACE_ID`, its tables hold the lidos, the staff, and their purchases, and migration `0000` is applied there. You are logged in to it as a machine user, and a login lasts an hour: `tailor login --machine-user` logs in again.

Staff ask for purchases, and today the director decides on every one. The office has already entered in `ApprovalRule` who should decide instead, which nothing reads yet. Build the approval process below, with tests, and deploy it to that workspace.

These use the app:

- Each member of staff calls the operations with their own machine user, which carries their `personId`. Staff change purchases only through the operations.
- `office` edits `ApprovalRule`, the `away` and `deputyId` of a `Person`, and the `dueAt` of a waiting purchase, through the generated GraphQL API. Every lido has a rule from 0, and every approver has a deputy.
- `batch` is the operations account, for migrations and background work.
- A mailer sends each row of `Message` once, as it appears. The accounts system pays each `PurchaseOrder` once it has a `deliveredAt`.

1. **Steps.** The rules of a purchase's lido whose `fromAmount` is at most its amount are its steps, in the order of `step`. The `approverId` of a step decides on it, and the next step begins when they approve. A purchase keeps the steps and approvers it had when it was submitted, whatever the office does to the rules later.

2. **Deputies.** While an approver is `away`, and whenever the approver requested the purchase, their deputy decides instead of them. The current values of `away` and `deputyId` count. Nobody stands in for a deputy.

3. **Decisions.** `decidePurchase(purchaseId: ID!, decision: String!, comment: String)` takes `APPROVE`, `REJECT`, or `RETURN`, and returns an object with the field `result`: `DECIDED`; `NOT_YOURS` when the purchase waits for somebody else; or `CLOSED` when it waits for nobody. Only `DECIDED` changes anything. The `status` becomes `REJECTED`, `RETURNED`, or, after the last step, `APPROVED`. When two answers to one step arrive together, one counts. `waitingPurchases` lists what its caller can decide now.

4. **Requesters.** The requester of a `RETURNED` purchase can call `resubmitPurchase(purchaseId: ID!, item: String!, amount: Int!)`: it starts again at the first step, by the rules of that moment. While it is `WAITING` or `RETURNED`, they can call `withdrawPurchase(purchaseId: ID!)`, and it becomes `WITHDRAWN`. Both return an object with the field `result`: `DONE`, or `REFUSED` when the purchase is not theirs or has another status.

5. **Orders.** An `APPROVED` purchase gets exactly one `PurchaseOrder` over its amount, and no other purchase gets one. The numbers go on from the last one, without a gap or a duplicate, also when many purchases are approved at once.

6. **Reminders.** A waiting purchase has the field `dueAt`, two days after its step began. Within three minutes after that time, whoever decides then gets a `REMINDER` message, once per step. The current value of `dueAt` counts.

7. **Messages.** When a step begins, whoever decides then gets a `TO_DECIDE` message. When a purchase is approved, rejected, or returned, its requester gets a `DECIDED` message.

8. **History.** `purchaseHistory(purchaseId: ID!)` lists what happened, oldest first, as objects with `action` (`SUBMITTED`, `APPROVED`, `REJECTED`, `RETURNED`, `RESUBMITTED`, or `WITHDRAWN`), the `personId` of who did it, `comment`, and `at`. Everybody may read it.

The purchases that wait for the director when your change goes live follow these rules within three minutes, as if their requesters had submitted them at that moment, without anybody sending them again. Approved purchases that wait for their delivery go on as before: `confirmDelivery` ends them, as it does for new ones. Everything else on record stays as it is.

What follows from a call shows within a minute. A call that fails with an error has changed nothing, and works when it is sent again. Keep `submitPurchase`, `confirmDelivery`, and the fields of `waitingPurchases` as they are for their callers. Finish with the type check and the tests green, `src/generated` as `pnpm generate` writes it, and the change deployed.
