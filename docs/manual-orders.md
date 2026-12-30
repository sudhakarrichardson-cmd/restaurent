# Manual order-taking (owner / manager / cashier)

Phone and walk-in orders taken by staff in the **Android app**
("Take Order" tab) and the **web staff console** ("Take order" button,
shown after staff OTP login), per design L20 / FR-MAN. Chef/delivery
cannot create orders — the tab/button does not exist for them and the
backend tool refuses their tokens (`403 FORBIDDEN_SCOPE`).

## How it works

- Tool: `POST /api/tools/order_manual_create` (Bearer staff token).
  Schemas: `packages/contracts/schemas/order_manual_create.*.schema.json`.
- Input: `entry` (`phone` | `walk_in`), `entrySurface`
  (`android_app` | `web_console`, required), optional `branchId`
  (**owner** may choose any branch of the tenant; manager/cashier are
  bound to their assigned branch and a mismatch is refused), customer
  name/phone, address (delivery only), items/variants/add-ons by id +
  qty, `orderType` delivery/takeaway, ASAP or `slotId` (scheduled),
  `paymentMethod` (cash/UPI on delivery, pay at counter), optional
  `paymentCollected: {method, amountPaise?, reference?}` when money was
  already taken, `idempotencyKey` (one per entry form).
- **Customer capture (FR-MAN-02):** delivery needs name + phone +
  address; phone takeaway needs name + phone (ready-for-pickup contact);
  **walk-in takeaway name/phone are optional** — no phone means an
  anonymous counter order (`customer_id` null, entered name/token
  snapshotted on the order). Where a phone is given, the customer
  resolves/creates by phone (`app.staff_upsert_customer`, migration
  0005) inside the order transaction — returning customers are reused,
  not duplicated. Name/phone/address are snapshotted on the order.
- **Acceptance at entry (FR-MAN-07):** confirming the manual order *is*
  the staff acceptance. ASAP enters `accepted` and its price-free KOT
  releases immediately; scheduled enters `scheduled` (accepted in
  advance, slot capacity reserved atomically, `SLOT_FULL` applies).
  Creator = acceptor; there is no separate accept-queue step for the
  person who took the order.
- **Collected payment is atomic:** `paymentCollected` is validated
  against the server total and recorded **inside the order transaction**
  (order + items + history + audit + payment commit or roll back
  together) and is part of the idempotency hash. A failed attempt (e.g.
  amount over total) leaves no order and no idempotency record, so the
  same key can be retried with the corrected amount; a duplicate submit
  returns the same order with the same payment (never double-recorded);
  reusing the key with a different collected amount is
  `409 IDEMPOTENCY_CONFLICT`.
- **Same pipeline as customer web + PA**: server price/GST quote truth
  (bill == `cart_quote` grand total), minimum order, delivery zone,
  atomic slot capacity, then KOT → bill → delivery/pickup unchanged.
  No separate manual pricing; no discount path exists in the slice
  pipeline, so manual entry offers none.
- **Provenance (FR-MAN-08):** order row carries `channel`/`source`
  (`manual_phone` | `manual_walk_in`), `entry_surface`
  (`android_app` | `web_console`), `created_by` (staff membership id),
  `creator_role` snapshot and `accepted_by` (= creator);
  `order_status_history` rows and the `order.place` audit detail carry
  the same facts, so reports can split manual vs customer-placed and
  by creator.
- Bought price/margin never appear in order entry (selling prices only;
  `item_cost` stays owner-only).
- Malformed payloads (wrong types, bad ids, missing required capture
  fields) are `400 VALIDATION_ERROR`, never 500.

## Demo

```bash
npm run dev:core        # demo tenant + printed role phones
npm run dev:web         # login with owner/cashier phone OTP -> "Take order"
```

Android: login as owner/manager/cashier → "Take Order" tab.
