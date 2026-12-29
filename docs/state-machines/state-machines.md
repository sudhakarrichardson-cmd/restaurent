# State Machines — PlotFarms-Restaurent (Phase 0)

Status: Phase 0 contract, v1. Closes design §18.4 **B4** (state-machine half)
and **B5** (slot/idempotency specifics). Source design §14, §11.1, §6.3, §18.11.
Guard implementation: `packages/contracts/state-machines.mjs`
(tests: `packages/contracts/state-machine.test.mjs`).

## 0. Common rules

1. **Server is the only writer.** App/web/agent request transitions through MCP
   tools; Core checks the guard, writes state + append-only status history +
   audit, and pushes the customer update on the original channel (sticky).
2. **Illegal jump** → `STATE_CONFLICT` with `details.current_state`. The UI
   refreshes from current state; it never guesses.
3. **State-idempotent**: repeating a transition already applied (double-tap
   accept, retried delivered) returns current state with success — combined
   with idempotency keys (retention ≥ 90 days + in-flight lock, contracts
   README) a retry can never double-apply.
4. **Actors**: `owner`, `manager`, `cashier`, `chef`, `delivery`, `customer`,
   `system` (auto-accept config, timers, verified provider callbacks).
   Tenant/branch/role come from the token; branch-scoped staff act only on
   their branches; delivery staff only on orders assigned to them.
5. **Reason mandatory** for `rejected`, `delivery_failed`, `void` (and refund
   records). Reasons shown to the customer where customer-facing (reject).
6. **Timeouts are timers in Core**, not client behaviour. Every timeout below
   either escalates visibly or transitions with a customer message — an order
   is never silently dropped.
7. Orders are **never hard-deleted**: cancel/void/reject/no-show are states
   with actor + reason + time (§13.6.4).

Locked slot defaults (configurable per branch): slot 30 min, advance window
3 days, cut-off 60 min before slot, capacity **20 orders/slot** (orders, not
items), kitchen release lead 30 min, **accept-at-booking**,
**price-at-booking honoured** (including on reschedule).

---

## 1. Order machine

States (design §14.1 + Phase-0 B4 additions `void`, `no_show`, `returned`):

`placed`, `scheduled_pending_acceptance`, `scheduled`, `accepted`, `preparing`,
`ready`, `out_for_delivery`, `delivery_failed`, `returned`, and terminal
`delivered`, `picked_up`, `rejected`, `cancelled`, `void`, `no_show`.

Creation: `order_place` (ASAP) → `placed`; with slot → capacity reserved
atomically → `scheduled_pending_acceptance`. Auto-accept config moves
`placed → accepted` / `scheduled_pending_acceptance → scheduled` immediately
(actor `system`).

| From | To | Actor | Trigger | Timeout / guard |
|---|---|---|---|---|
| placed | accepted | cashier/manager/owner, system (auto) | Staff accept / auto-accept | Accept limit default **5 min**; reminder at half; on timeout escalate to manager/owner, then per config auto-reject (customer message + auto-refund if prepaid) or keep waiting with "still confirming" update |
| placed | rejected | cashier/manager/owner, system (timeout) | Decline, **reason mandatory** | Prepaid → automatic full refund, no owner approval needed |
| placed | cancelled | customer (in window), cashier/manager/owner, system | Cancel request | Customer self-cancel only inside free-cancel window (default 10 min / before accept) |
| placed | void | owner/manager | Erroneous/duplicate entry, reason mandatory | Distinct from cancel: no customer fault; prepaid → full refund |
| scheduled_pending_acceptance | scheduled | cashier/manager/owner, system (auto) | **Accept at booking** (locked) | Escalate if still unaccepted as slot approaches; see §3 |
| scheduled_pending_acceptance | rejected | cashier/manager/owner, system | Decline in advance, reason mandatory | Capacity released; prepaid full refund |
| scheduled_pending_acceptance | cancelled | customer (before cut-off), staff, system | Cancel | Free until cut-off (60 min before slot default); capacity released |
| scheduled_pending_acceptance | void | owner/manager | Erroneous entry | Capacity released |
| scheduled | accepted | system, owner/manager/cashier (manual early release, audited) | Auto-release at `prep_start = slot − 30 min`; KOT prints (queues + alert if printer offline) | Fires **only** from `scheduled`; unaccepted order never auto-releases (§3) |
| scheduled | cancelled | customer (before cut-off), staff, system | Cancel | After cut-off: §14.4 rules; after release kitchen-started rules apply |
| scheduled | void | owner/manager | Erroneous entry | Capacity released |
| scheduled | no_show | cashier/manager/owner, system | Pickup slot + grace passed, uncollected | Prepaid handling per §5; capacity already consumed |
| accepted | preparing | chef/cashier/manager/owner | Kitchen starts (KOT printed at accept/release) | Prep SLA breach → cashier/manager alert |
| accepted | ready | chef/cashier/manager/owner | Pre-packed item skips preparing | KOT still printed; stock deduction still at accept/release |
| accepted | cancelled | customer (request, in window), cashier/manager/owner | Cancel before kitchen start | Prepaid full refund (no cancellation charge in v1) |
| accepted | void | owner/manager | Erroneous entry | Reason mandatory |
| preparing | ready | chef/cashier/manager/owner | Packed/ready | ETA to customer updates |
| preparing | cancelled | **owner only** | Kitchen started (L15) | Owner decides refund full/partial/none with reason |
| ready | out_for_delivery | delivery (assigned), cashier/manager/owner | Assigned + picked up | Unassigned-ready alert after default 10 min; delivery orders only |
| ready | picked_up | cashier/manager/owner, customer (self-confirm if enabled) | Takeaway collected | Takeaway only; payment may still be settling (§2) |
| ready | cancelled | **owner only** | Food ready | Owner refund decision |
| ready | no_show | cashier/manager/owner, system | Takeaway not collected after grace (default 30 min, configurable) | Prepaid per §5 |
| out_for_delivery | delivered | delivery (assigned), cashier/manager/owner | Delivered; collect amount recorded or left outstanding (§2 COD) | Delivery orders only |
| out_for_delivery | delivery_failed | delivery (assigned), cashier/manager/owner | Attempt failed, **reason mandatory** | Customer gets "could not reach you" + contact prompt |
| delivery_failed | out_for_delivery | delivery/cashier/manager/owner | Retry attempt | — |
| delivery_failed | delivered | delivery (assigned), staff | Customer reached at door on retry | — |
| delivery_failed | returned | delivery/cashier/manager/owner | Food brought back to restaurant | Cashier decides re-dispatch or cancel |
| delivery_failed | cancelled | cashier/manager/owner | Give up after failed attempt | Refund per owner decision if kitchen started (it has) |
| returned | out_for_delivery | delivery/cashier/manager/owner | Re-dispatch | Food-quality/time guard is staff judgement, audited |
| returned | cancelled | owner/manager | Dispose/write off | Refund per owner decision; stock not restored for cooked food |

**Invalid transitions** (examples, all → `STATE_CONFLICT` + current state):
`placed → preparing/ready/delivered`, `scheduled → preparing` (must release to
`accepted` first), `scheduled_pending_acceptance → accepted` (unaccepted never
auto-releases), any transition out of a terminal state, `ready →
out_for_delivery` on a takeaway, `ready → picked_up` on a delivery order,
chef accepting/cancelling (`FORBIDDEN_SCOPE`), customer cancelling outside
the window or after kitchen start (`STATE_CONFLICT`, staff path offered).

**Stock effect** (§14.3): stock-tracked items deduct at kitchen release
(`accepted` ASAP / `prep_start` scheduled — never at advance acceptance) and
restore on `rejected`/`cancelled`/`void` before delivery; ledger keys
`order:{id}:{stock_item}:out|restore` make retries safe. Cooked dishes deduct
nothing until recipe-BOM phase 2.

## 2. Payment machine (independent of order state)

States: `unpaid`, `payment_pending`, `partially_paid`, `paid`,
`refund_pending`, `partially_refunded`, `refunded`, `refund_failed`, `void`.
Method detail (cash/UPI/online, split rows) lives on payment records; the
design's `paid_cash/paid_upi/paid_online` names are `paid` + `paid_method`,
because split cash+UPI (B4) cannot be a single method name.

| From | To | Actor | Trigger / guard |
|---|---|---|---|
| unpaid | payment_pending | customer/cashier/owner/manager/system | Online payment attempt started |
| unpaid | partially_paid | customer/cashier/delivery/owner/manager/system | Part collected (e.g. ₹200 of ₹426 COD, or split part 1); guard `0 < paid < due` |
| unpaid | paid | customer/cashier/delivery/owner/manager/system | Full collection; guard `paid ≥ due` |
| unpaid | void | owner/manager/system | Order cancelled/rejected/void unpaid — nothing to collect or refund |
| payment_pending | paid / partially_paid | **system only** | Verified provider callback (signature checked, replay = no-op). A customer/staff claim never marks paid. |
| payment_pending | unpaid | system | Attempt failed/expired; retry online or fall back to COD |
| payment_pending | void | owner/manager/system | Order cancelled while attempt open; late success callback then auto-refunds (see below) |
| partially_paid | paid | customer/cashier/delivery/owner/manager/system | Balance collected (split cash+UPI completes here) |
| partially_paid | payment_pending | customer/cashier/system | Pay balance online |
| partially_paid | refund_pending | owner/manager/cashier/system | Refund of the paid part (cancel after part-payment) |
| paid | refund_pending | owner/manager/cashier, system (auto-refund on reject/timeout) | Refund approved/triggered; guard refund ≤ paid |
| refund_pending | refunded | system (provider callback), owner/manager (manual cash/UPI record) | Full refund settled + credit note issued |
| refund_pending | partially_refunded | system, owner/manager | Partial refund settled + credit note for that part |
| refund_pending | refund_failed | system | Provider failure; owner/manager alerted |
| partially_refunded | refund_pending | owner/manager/cashier | A further partial refund (cumulative ≤ paid) |
| refund_failed | refund_pending | owner/manager/system | Retry refund |

**COD delivered-unpaid**: order may reach `delivered`/`picked_up` while payment
is `unpaid` or `partially_paid` (collect-pending). It appears in daily sales
`outstanding_cod_paise` and the cashier/delivery reconciliation list, ageing
by business date; collecting later is a payment transition only and does not
reopen the order. Owner/manager may write off outstanding COD only via a
recorded adjustment with reason (audit), never by editing state silently.
**[Assumption: write-off tool is Phase 2; slice shows the outstanding list.]**

**Payment success after cancellation**: callback for a cancelled/void order
moves payment to `refund_pending` automatically (system) and refunds in full;
the order state does not resurrect.

## 3. Scheduled (slot booking) machine

Mirrors order states while scheduled, so slot capacity has its own lifecycle:
`slot_reserved` (= `scheduled_pending_acceptance`) → `confirmed` (= `scheduled`)
→ `released` (prep_start, order `accepted`) → `completed` (order
delivered/picked_up). Terminal: `rejected`, `cancelled`,
`expired_unaccepted`, `no_show`, `completed`.

| From | To | Actor | Trigger / guard |
|---|---|---|---|
| — (creation) | slot_reserved | customer/staff via `order_place` | Atomic check-and-reserve in one DB transaction: slot bookable (within advance 3 d, before cut-off 60 min, session fit, not blackout) and `booked_count < capacity (20)`. Race for last place: exactly one wins; loser gets `SLOT_FULL` + nearest slots. Past cut-off → `SLOT_CLOSED`. |
| slot_reserved | confirmed | cashier/manager/owner, system (auto-accept) | Accept at booking |
| slot_reserved | rejected / cancelled | staff / customer-in-window | Capacity released in same transaction |
| slot_reserved | expired_unaccepted | system | `prep_start` reached still unaccepted: escalate to manager/owner + customer contact; **never prints KOT as accepted**, never auto-confirms. Prepaid → refund if restaurant cannot fulfil. |
| confirmed | released | system at `prep_start`, staff manual early (audited) | KOT prints; stock deducts now, not at booking |
| confirmed | cancelled | customer before cut-off, staff | Free cancel/reschedule until cut-off; capacity released |
| confirmed | no_show | staff/system | Pickup slot + grace passed |
| released | completed | system | Order delivered/picked_up |
| released | cancelled | owner only | Kitchen started rules |
| released | no_show | staff/system | Ready but uncollected after grace |

**Reschedule** is an atomic capacity swap (release old + reserve new in one
transaction; failure leaves the original slot intact) and **keeps
price-at-booking snapshot prices**. Reschedule after cut-off needs staff;
after release it is a cancel + new order, not a reschedule.
**Reminders**: customer at booking, 1 h before slot, at prep start (defaults);
cashier heads-up before slot. Reminder failure is logged/alerted.
**Offline**: a new scheduled slot cannot be confirmed offline (capacity
unknown) — provisional request only, confirmed after sync capacity check;
already-confirmed scheduled orders are cached so release/KOT work offline.
**Timezone**: slots are branch-local wall-clock, stored as UTC instants;
"tomorrow 1 PM" resolves in branch timezone and is read back with full date.

## 4. Reservation machine (table reservations module)

Module-gated (not in §18.11 slice build; contract fixed now). States:
`requested`, `confirmed`, `counter_proposed`, `seated`, `completed`,
`rejected`, `cancelled`, `no_show`, `expired`.

| From | To | Actor | Trigger / guard |
|---|---|---|---|
| — | requested | customer/staff | Date/time/party size/name/phone; capacity checked atomically per branch config |
| requested | confirmed | cashier/manager/owner, system (auto-confirm within capacity) | Confirm; reminder scheduled |
| requested | counter_proposed | cashier/manager/owner | Offer alternate time/table |
| requested | rejected | cashier/manager/owner | Decline (reason if configured) |
| requested | cancelled | customer/staff | Withdraw |
| requested | expired | system | No staff response within response window (default 30 min) |
| counter_proposed | confirmed | customer (accepts), staff | Customer accepts counter time; capacity re-checked atomically |
| counter_proposed | cancelled / expired | customer/staff / system | Decline / no answer in window |
| confirmed | seated | cashier/manager/owner | Party arrived; may link to dine-in order later |
| confirmed | cancelled | customer (before slot), staff | Free cancel default until slot time |
| confirmed | no_show | cashier/manager/owner, system | Grace (default 15 min) after slot, party absent |
| seated | completed | cashier/manager/owner, system | Table freed |

Invalid: `requested → seated`, `confirmed → completed` (must seat first),
any exit from terminal states. Overbooking prevented by atomic capacity;
owner/manager override, if enabled, is explicit and audited.

## 5. Cancel / refund interaction (order × payment)

| Situation | Order | Payment | Money |
|---|---|---|---|
| Cancel/reject before accept, prepaid | cancelled/rejected | paid → refund_pending → refunded (system auto) | Full refund incl. delivery; no credit note (no invoice yet) |
| Cancel/reject before accept, COD | cancelled/rejected | unpaid → void | Nothing moves |
| Cancel accepted, kitchen not started, prepaid | cancelled | → refund_pending → refunded | Full refund; credit note (invoice issued at accept) |
| Cancel after kitchen start | cancelled (owner only) | → refund_pending → refunded/partially_refunded | Owner-decided amount; credit note for refunded part |
| Partial item refund, delivered | stays delivered | paid → refund_pending → partially_refunded | Line amount only, delivery not refunded; credit note (money spec E9) |
| Delivery failed → cancelled, prepaid | cancelled | → refund_pending → refunded/partially_refunded | Owner decision; delivery charge per fault |
| No-show pickup, prepaid | no_show | stays paid, or refund_pending if owner refunds | Default: no automatic refund; owner decision with reason **[Assumption — confirm policy]** |
| No-show / cancel, COD unpaid | no_show/cancelled | unpaid → void | Collect amount zeroed |
| COD delivered, part-paid | delivered | partially_paid (outstanding) | Balance collectable later; ageing in reconciliation |
| Online success after cancel | stays cancelled | → refund_pending → refunded (system) | Automatic full refund |

Refund amount can never exceed amount paid; every post-invoice refund issues a
credit note (money spec §7). Refund to original method by default; cash/UPI
counter refunds recorded manually by owner/manager with reason.

## 6. Tests mapping to design §6.3

Implemented now (`state-machine.test.mjs`, 21 tests; `money.test.mjs`, 25;
`contract.test.mjs`, 17):

| §6.3 area | Covered here |
|---|---|
| Ordering & pricing | Minimum-order edge (at / 1 paise below), delivery radius/band edge, price-changed contract (`PRICE_CHANGED`), duplicate `order_place` idempotency contract (README; server test in slice) |
| Scheduled slots | Capacity/full + cut-off contract (`SLOT_FULL`/`SLOT_CLOSED`, nearest slots), unaccepted-at-prep_start expiry, accept-at-booking, price-at-booking honoured (config lock), reschedule atomic-swap rule |
| Roles & privacy | Chef cannot accept/cancel, delivery assignee-only, KOT/delivery/staff schemas cost- and price-free, owner-only daily_sales |
| Payments/GST | GST inclusive/exclusive rounding per line, odd-paise split, discount guards, partial/full refund + credit-note amounts, refund-after-kitchen-start owner gate, payment-pending callback-only paid, split/partial payment guards |
| Activation codes | Pre-auth whitelist (GSTIN leak rejected), tenant-from-code (client tenant_id rejected), code lifecycle error codes |
| Customer/order data | Snapshot-priced refunds, no-hard-delete states, role views in `order_status` |

Still to implement in the slice build (server/integration, not guard-level):
slot race under concurrency (two customers, last place), idempotency replay +
in-flight duplicate against the DB, RLS/tenant-isolation per role, accept
timeout timers, reminder delivery, offline provisional-slot sync conflict,
timezone/DST slot generation, printer-offline KOT queue. These are §6.3
acceptance tests for the slice, listed here so they are not lost.
