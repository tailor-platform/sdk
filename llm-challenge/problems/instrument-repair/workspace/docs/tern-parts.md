# Tern Parts

Tern Parts supplies the parts for our repairs. Our code reaches its ordering system through its client `src/tern-parts-client.ts`, which belongs to them: keep it as it is. It needs no login. It works only inside a function on the Platform, and only in the workspace where their app `tern-parts` runs. We use its two operations.

```ts
partPrice({ part }); // data: { price }
placeOrder({ orderKey, part, quantity }); // data: { status, orderId }
```

- `partPrice` gives the current price of one piece, a decimal string such as `"12.40"`. It answers for every part in the catalogue, which is where the front desk picks `Repair.partCode` from.
- `placeOrder` orders `quantity` pieces of a part.
  - `orderKey` is a text of our choice that identifies the order. When a key was used before, Tern Parts places no new order and returns the first one.
  - `status` is `ACCEPTED`, with the order's `orderId`, or `REFUSED`, without one. Tern Parts refuses parts that it no longer supplies. A refusal is final.

## When it fails

The system is often down, usually for less than a minute and sometimes for hours. A failed call does not throw: it returns `errors` filled and `data` empty:

```json
{ "data": null, "errors": [{ "message": "Error: temporarily unavailable" }] }
```

An error does not say whether the order was placed: Tern Parts may have stored it before it failed.
