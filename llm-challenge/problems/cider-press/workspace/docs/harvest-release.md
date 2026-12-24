# The harvest release

What the cooperative agreed for this season. The office starts using it as soon as it is deployed.

## Grades

Every delivery has a grade, worked out from its brix, which has one decimal. The office's screens send the grade with the deliveries the office enters.

| brix               | grade     |
| ------------------ | --------- |
| 13.0 and above     | `DESSERT` |
| 10.0 to below 13.0 | `CIDER`   |
| below 10.0         | `JUICE`   |

## One delivery per ticket

The weighbridge sends a ticket again when it got no answer, and when the operator corrects something on it: the grower, the variety, the weight, the brix, or the time. The last message about a ticket to arrive is the right one, in all its values, and `createdAt` says when each arrived. The office wants to see one delivery per ticket, so `ticket` becomes unique.

## Credit in millilitres

Until now `Grower.pressCredit` held the credit a grower brought into the season in whole litres, and the office worked out the rest by hand. From this release on, every amount of credit is in millilitres, 1,000 to the litre:

- `Grower.pressCredit` stays the credit the grower brought into the season, now in millilitres.
- Each delivery, also one the office enters, earns 600 millilitres per kilo. That is one `CreditEntry` with `source` `DELIVERY`, the ticket as `reference`, and the delivery's grower.
- Each voucher that was not redeemed (`redeemedAt` is empty) becomes one `CreditEntry` with `source` `VOUCHER`, the voucher's code as `reference`, and the voucher's grower. Redeemed vouchers are used up. The `Voucher` table is no longer needed after that.

When the office changes or deletes a delivery in its screens, it corrects the credit entry itself where that is needed; this release does not have to.

`pressBalance` answers a grower's balance: `pressCredit` plus the grower's credit entries. Draws are settled at the end of the season and do not count here.
