# Tern Parts

Tern Parts supplies the parts for our repairs. Its ordering system is a GraphQL API at the address in `src/tern-parts-url.ts`. It takes `POST` requests with a JSON body (`query`, `variables`) and needs no login. We use two operations.

```graphql
partPrice(part: String!) { price } # query
placeOrder(orderKey: String!, part: String!, quantity: Int!) { status orderId } # mutation
```

- `partPrice` gives the current price of one piece, a decimal string such as `"12.40"`. It answers for every part in the catalogue, which is where the front desk picks `Repair.partCode` from.
- `placeOrder` orders `quantity` pieces of a part.
  - `orderKey` is a text of our choice that identifies the order. When a key was used before, Tern Parts places no new order and returns the first one.
  - `status` is `ACCEPTED`, with the order's `orderId`, or `REFUSED`, without one. Tern Parts refuses parts that it no longer supplies. A refusal is final.

## When it fails

The system is often down, usually for less than a minute and sometimes for hours. A failed request still gets HTTP status 200, with `errors` filled and `data` empty:

```json
{ "data": null, "errors": [{ "message": "Error: temporarily unavailable" }] }
```

An error does not say whether the order was placed: Tern Parts may have stored it before it failed.
