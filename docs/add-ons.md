# Add-ons: tables, counter, kitchen, menu and regular guests

Each restaurant switches on only what it needs: staff app, owner, **Manage > Add-ons**.
Everything here is **off** for every restaurant until then, also for the demo. While a
switch is off its buttons do not exist and the server refuses it with `MODULE_DISABLED`.
Switching off keeps what was saved.

| Switch | What it does |
|---|---|
| Orders at the table | Food in rounds on one bill, split bills, QR code on the table |
| Discounts | By percent or amount, with a reason; above a limit only with a code |
| UPI QR with the amount | The customer scans and pays exactly the bill |
| Cash drawer and day close | Count at the start and the end, see what is missing |
| Kitchen timers and sound | A clock on each ticket, amber then red, and a sound for a new one |
| Pause online orders | Web and chat orders stop for a while; counter and phone go on |
| Menu from a spreadsheet | Download the menu, change it in Excel, load it again |
| Required choices | "Choose 1 curry" before a dish can be ordered |
| Happy hours | Lower prices at set days and times |
| Coupons | Codes that take something off |
| Points for regular guests | Collected by phone number, used on a later bill |

## Who can do what

| | Owner | Manager | Cashier | Chef |
|---|---|---|---|---|
| Switch add-ons on and off, and their settings | yes | no | no | no |
| Order, serve, take off, split, move, bill at a table | yes | yes | yes | no |
| Cancel a whole bill, make or renew a table code | yes | yes | no | no |
| Give a discount without a code | any | up to 10%* | 0%* | no |
| Make an approval code | any | up to their limit | no | no |
| Open and close the cash drawer | yes | yes | yes | no |
| See what should have been in the drawer | yes | yes | no | no |
| Pause online orders | yes | yes | yes | no |
| Happy hours, coupons, choices, menu file, change points | yes | no | no | no |

\* The owner can change these two limits.

## Tables

1. Switch on "Orders at the table". Add tables under **Manage > Set up tables**.
2. Staff open the **Tables** tab, choose a table and send dishes. Each time is a *round*
   with its own kitchen ticket, and all rounds are on one bill.
3. A dish that is taken off needs a reason. The kitchen sees it in red, and the phone
   that prints tickets prints a "CANCELLED" slip.
4. **Split:** "Split off some dishes" moves dishes to a second bill. To share one bill
   equally, make the bill and use "Take a part" for each person.
5. **Make the bill** gives the invoice number. After that no dish can be added; new food
   starts a new bill. The table is free when the bill is paid in full.

**QR code on the table.** Fill in the web shop's address in the add-on's settings, then
print each table's code. On a test at home the address is the PC, such as
`http://192.168.1.20:8080`. Guests scan it, see the menu and ask for dishes. *Nothing is
cooked before staff accept it*, and an unanswered request ends after 30 minutes. Until
"Guests order with the QR code" is on, guests can only look. If somebody misuses a code,
make a new one: the old one stops at once.

No service charge is added. Dine-in needs the internet; offline orders are for phone and
walk-in only.

## Counter and kitchen

- **Discount approval.** The manager or owner makes a six-digit code under **Manage >
  Approve a discount** and tells it to the cashier. It works once, for 10 minutes, up to
  the percentage it was made for. The database keeps who approved what.
- **UPI QR.** Shown when taking a payment, and printed on a bill that is not paid yet. The
  money goes straight to the UPI id in the settings. *No bank tells the app that the money
  came*: look in your own UPI app before pressing "UPI". Check the id by paying yourself
  Rs.1 first.
- **Cash drawer.** Open it before the first order of the day is paid: only cash taken while
  it is open is counted. The cashier counts without seeing what ought to be there. A closed
  day cannot be changed.
- **Pause.** From 15 minutes to 12 hours; it ends by itself. Orders already placed and
  guests at tables are not affected.

## Menu and regular guests

- **Menu file.** In the web shop, sign in as the owner and open "Menu file". Download the
  menu, change it, and choose the file. You first see what would change; nothing is saved
  before you agree. Dishes are matched by name, so a renamed dish counts as a new one.
  A dish that is missing in the file stays on the menu. How cells are written:

  | Column | Example |
  |---|---|
  | Sizes | `Half=120;Full=220` |
  | Add-ons | `Extra cheese=30;Butter=10` |
  | Choices | `Curry(1-1)=Dal\|Palak paneer:20` (choose 1; Palak paneer costs Rs.20 more) |

- **Required choices.** In the staff app's Menu tab, the list button beside a dish.
- **Happy hours** lower the price of the dishes, for every way of ordering. If two apply,
  the lower price counts. The guest pays the price that was shown when they ordered.
- **Coupons** can have a minimum order, a highest discount, dates, and a limit in all and
  per customer. A cancelled order gives the use back.
- **Points.** By default 5 points for every Rs.100 that was paid, each worth Rs.0.50, usable
  from 50 points for at most half of a bill. They are added when the order is paid and handed
  over, and taken back with a refund.

What comes off a bill, in this order: the staff's discount, the coupon, the points. GST is
worked out after that, because all three are shown on the invoice. **Ask your accountant to
look at one bill with a discount.**

## Not built

Courses, separate kitchen stations, "ready" per dish, a self-order kiosk, tips, different
prices per branch, and a UPI payment that confirms itself (that needs a payment company).
Not tested yet: a real UPI app, a real printer and a physical phone.

## For developers

Migrations `0016` to `0018`. Code: `services/core-mcp/src/` `pricing-addons.mjs` (every
price change, called by `priceCart`), `counter.mjs`, `rewards.mjs`, `menu-tools.mjs`,
`dine-in.mjs`. One table bill is one row in `orders` with `order_type = 'dine_in'`, which is
`accepted` while open and `picked_up` once paid; a round is a `kitchen_ticket`. `kot_list`
gives a ticket's id as `orderId`, so the kitchen screen treats both the same. Module names:
`dine_in`, `discounts`, `upi_qr`, `day_close`, `kitchen_display`, `pause_orders`,
`menu_import`, `menu_choices`, `price_rules`, `coupons`, `loyalty`. Tests:
`tests/addons-*.test.mjs`, `apps/android/test/addons*_test.dart`.
