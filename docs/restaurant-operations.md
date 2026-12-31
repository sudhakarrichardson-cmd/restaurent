# Stock, staff, tables, refunds, reports and orders without internet

Phase 3. Everything works on your own PC with the demo restaurant. Each part has
a switch in the staff app under **Manage > Restaurant settings**. A real
restaurant starts with all of them off; the demo restaurant has them on.

## Who can do what

| | Owner | Manager | Cashier | Chef | Delivery |
|---|---|---|---|---|---|
| See stock, record what was used or wasted | yes | yes | yes | yes | no |
| Count stock, take in goods, draft a purchase order | yes | yes | no | no | no |
| Confirm a purchase order | yes | no | no | no | no |
| See or enter a **bought price**, cost or margin | yes | no | no | no | no |
| Clock in and out, own shifts and tasks | yes | yes | yes | yes | yes |
| Plan shifts and tasks, correct attendance | yes | yes, not their own | no | no | no |
| Table bookings | yes | yes | yes | no | no |
| Refund before cooking starts, or after the order was handed over | yes | yes | no | no | no |
| Refund while it is being cooked or delivered | yes | no | no | no | no |
| Take orders without internet | yes | yes | yes | no | no |
| Decide about an offline order that no longer fits | yes | yes | no | no | no |
| Sales, GST and margin report | yes | no | no | no | no |
| Stock and attendance report | yes | yes | no | no | no |

The database itself refuses bought prices to everybody but the owner. They are never
shown in a chat, not even to the owner.

## Stock and purchase orders

- An order takes its ingredients out of stock when it is **accepted**, and puts them
  back when it is cancelled. How much a dish uses is set on the stock item.
- Below its warning level an item shows as low, and the owner is told in chat.
- "Order everything that is low" writes one **draft**. The owner confirms it. When the
  goods come in, staff enter what really arrived.
- The app does not send the order to the supplier. It has a button to call them.

## Attendance, shifts, tasks

The server's clock counts, not the phone's. A forgotten clock-out is corrected with a
reason, and the correction stays visible. There is no salary calculation.

## Table bookings

Guests book in the web shop or in chat; staff can book too. The table is held from the
moment the guest asks. Staff confirm, offer another time, or refuse with a reason.
Defaults: 90 minutes per booking, up to 12 people, up to 30 days ahead.

## Online payment and refunds

**No payment company is connected.** On a PC the shop opens a page called "Test payment"
that stands in for one; no real money moves. On a server it does not exist, so online
payment stays unavailable there until an account is opened and connected. That
needs your approval, and business verification (KYC) by the company.

- An order counts as paid only when the payment company's signed message arrives.
- An online order that is not paid within 30 minutes is cancelled.
- If the restaurant refuses a paid order, the money goes back by itself.
- A refund can be for single dishes. It can never be more than was paid. After a GST
  invoice it gets a numbered credit note. **Have your accountant check one.**
- A cash or UPI refund stays open until someone taps "I gave it back".

For developers: `services/core-mcp/src/payment-provider.mjs` lists the functions a real
company needs. `PAYMENT_PROVIDER=off` hides online payment on a PC, and
`PAYMENT_STANDIN_REFUND=fail` makes the stand-in refuse refunds.

## Orders without internet

The staff app keeps the menu. When the server cannot be reached, phone and walk-in
orders are saved on the phone, encrypted, with a number of their own. The kitchen ticket and a
bill can be printed. The app sends them when the connection is back. An order
that is sent twice stays one order.

If a price changed, a dish is sold out, or the order is over 7 days old, the server
keeps it under **Offline orders**. The owner or manager keeps what the customer was told,
uses today's prices, or drops it with a reason.

Limits:

- Log in and open the menu once with internet first. A login ends after 12 hours and cannot be
  renewed without internet. Saved orders stay on the phone and go out after the next login.
- Only new orders for "as soon as possible". Accepting, cooking, delivery and stock need
  the server. Other phones do not see the order until it is sent.
- Do not uninstall the app or clear its data while orders are waiting.
- The bill printed offline has no GST invoice number. The invoice is made after sending.

## Reports

Sales by day, payment method and dish, GST, margin (dishes with a bought price for each
ingredient), stock, and attendance, for any range of days. "Save" puts a spreadsheet file (CSV) into
the phone's Downloads; this needs Android 10 or newer. The kitchen plan shows what is
booked for today and tomorrow, without prices.

## Not included

Sending orders to suppliers, salary, deposits for table bookings, changing kg into g by
itself, orders on a table (dine-in), and owner pages on the web.
