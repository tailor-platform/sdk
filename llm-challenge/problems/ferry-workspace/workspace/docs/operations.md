# How the company runs on it

Everyone in the company works in screens that call the applications below. The screens log in as the machine users of `crew-auth`: `desk`, `foreman`, and, for the office, `batch`. The company that builds the crew's phone app already has the client ID of `crew-screens`, which the app will log in with.

## The desk: `ferry-booking`

- `sailingBoard` lists the sailings that have not left, the next one first, 20 to a page. A sailing's passenger list closes two hours before it leaves.
- `bookSeats` books seats for a passenger. The boarding notice goes out at the booking's `noticeAt`, two hours before the sailing leaves. It is set within a minute of the booking.
- `signOff` signs a sailing off once the boat has left. Within a minute, its bookings are closed: a booking with a `closedAt` is not refunded.
- The desk changes bookings in the generated API. The office enters the sailings and the staff there.

## The yard: `ferry-yard`

- `openOrders` lists the work orders that are not done, the most pressing one first, 100 to a page, because the foreman prints one sheet a day. An order is urgent from 48 hours before it is needed.
- The foreman enters work orders in the generated API and is reminded of each at its `noticeAt`, 48 hours before it is needed. It is set within a minute.
- `signOff` signs a work order off once the work is done. Within a minute, an order with `repeatDays` opens the next one, that many days later.
- Every Monday at 05:00 UTC, an order for the weekly inspection of the slipway opens.

## The office: `ferry-nightly`

- At 23:55 UTC, the seats booked that day are written to `DailyTotal`. The accountant reads the totals in the generated API and settles the harbour dues from them.
