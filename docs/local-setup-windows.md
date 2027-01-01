# Set up and test on your Windows PC

This is the first step. The order is: this PC, then the Dev server, then
production ([server guide](operations/self-hosted-supabase.md)). Go on only when
the checklist at the end passes.

Everything here stays on your PC. The restaurant, menu and people are made up.
The commands were tested on Linux with the same tools; the project's automatic
checks also run on Windows, but without Supabase.

## 1. Install first

| Program | Notes |
|---|---|
| [Git](https://git-scm.com/download/win) | Default choices |
| [Node.js](https://nodejs.org) 22 LTS | Newer LTS versions should work too |
| [Docker Desktop](https://docs.docker.com/desktop/setup/install/windows-install/) | Runs Supabase. Uses WSL 2, needs virtualization on in the BIOS and 8 GB memory. Check there that your Windows version is supported |

Plan for 16 GB memory if you can, and 20 GB free disk. For the staff app you
also need an Android phone, and for printing an 80mm Bluetooth printer.

Start Docker Desktop and wait until it says it is running. Then open
**PowerShell**. If `npm` is refused because "running scripts is disabled", type
`npm.cmd` instead of `npm`, and `npx.cmd` instead of `npx`.

## 2. Start a local Supabase

In a folder of its own, not inside the restaurant project:

```
mkdir $HOME\supabase-local
cd $HOME\supabase-local
npm init -y
npm install supabase --save-dev
npx supabase init
$f = (Get-ChildItem supabase\config.*).FullName
(Get-Content $f) -replace '\b543(2\d)\b', '553$1' | Set-Content $f
Select-String -Path $f -Pattern '\b5[45]3\d\d\b'
```

The `Get-Content` line gives the restaurant its own ports, 55320 to 55329.
Supabase's usual ports, 54320 to 54329, may belong to another project on this
PC. Run it once, before the first start. Then both can run side by side, if the
PC has enough free memory. It changes `config.jsonc`, or `config.toml` in older
Supabase versions.

The last line lists the ports. Go on only when all of them begin with 553:

```
npx supabase start -x realtime,storage-api,imgproxy,edge-runtime,logflare,vector,supavisor
```

The first start downloads about 5 GB. `-x` leaves out parts that
the restaurant app does not use. When it is ready, open Supabase Studio at
<http://localhost:55323>.

Later: `npx supabase stop` keeps your data, and the same `start` command brings
it back. Do not use `stop --no-backup`: it deletes the data.

## 3. Get the restaurant app and set it up

```
cd $HOME
git clone https://github.com/sudhakarrichardson-cmd/restaurent
cd restaurent
npm ci
npm run local:setup
```

If the project is already on your PC, open its folder and run `git pull` instead
of the first three lines.

`local:setup` writes a `.env` file with new secrets, creates the restaurant's
own schemas in the local Supabase, and adds the demo restaurant. It prints two
activation codes: **write them down**, they are shown once. In Studio, choose the
schema `restaurent` to see the tables.

To start again with a clean demo restaurant: `npm run local:setup -- --reset`.

## 4. Start it

Three PowerShell windows, all in `$HOME\restaurent`:

```
npm run dev:core
```

```
npm run dev:web
```

```
npm run dev:chat
```

Open <http://localhost:8080/r/demo-dosa-house>. Log in as the customer
`9000000021`; the login code is shown on the screen for now. Delivery works for
area `Kavali`, pincode `524201`. The restaurant's public website is at
<http://localhost:8080/site/demo-dosa-house>. (If you set up before the website
existed, run `npm run local:setup -- --reset` once to get its demo text. That
replaces the demo restaurant and its test orders.)

**RK Family Dhaba**, the real restaurant: website
<http://localhost:8080/site/rkdhaba>, web shop <http://localhost:8080/r/rkdhaba>.
Its menu, prices, hours and delivery charges are **samples** until the
restaurant gives the real ones; both pages say so. They are in
`restaurants/rkdhaba.json`: edit that file and run `npm run local:setup` again.
On this PC its staff log in with the same demo phone numbers (owner
`9000000011`, cashier `9000000013`, chef `9000000014`, delivery `9000000015`)
and the restaurant `rkdhaba`. Orders are accepted at any hour, so that you can
test at any time.

After a `git pull`, run `npm ci` and `npm run local:setup` again before starting. It
adds what is new and keeps your orders. Stop each with Ctrl+C.

Chat ordering: open <http://localhost:8788>, choose who you are, and type or speak.
No account is needed. Sentences to try, and how to connect Telegram:
[chat guide](chat-and-agents.md).

## 5. Staff app on your phone

1. Get the test app: on the
   [checks page](https://github.com/sudhakarrichardson-cmd/restaurent/actions),
   open the newest green run, download **staff-app-test-build**, unzip it, and
   copy `app-debug.apk` to the phone. Open it and allow the install.
2. Put the phone on the same Wi-Fi as the PC. In PowerShell run `ipconfig` and
   note the "IPv4 Address", such as `192.168.1.20`.
3. When Windows asks about Node.js and the firewall, allow **private networks**.
   Check from the phone's browser: `http://192.168.1.20:8787/health` shows "ok".
4. In the app, open the settings (gear) and set the server address to
   `http://192.168.1.20:8787` and the restaurant slug to `demo-dosa-house`.
5. Tap "Already activated? Log in with OTP" and use a staff number:

| Person | Phone |
|---|---|
| Owner | +919000000011 |
| Manager | +919000000012 |
| Cashier | +919000000013 |
| Chef | +919000000014 |
| Delivery | +919000000015, +919000000016 |

With one phone, log out and in again for each person.

Printer: pair it in Android's Bluetooth settings, then choose it in the app's
settings. Switch on "Print KOTs automatically" on one phone only.

## 6. Send login codes by email

Open the file with `notepad .env` and fill in:

```
LOGIN_CODE_SENDER=email
SMTP_PASSWORD=     the password from ZeptoMail: your Agent, SMTP/API, SMTP tab
EMAIL_FROM=        the sender address, on a domain verified in ZeptoMail
DEMO_LOGIN_EMAIL=  your own email address
```

Never put the password in chat. Then run `npm run local:setup` again, and
restart `npm run dev:core`. It must say nothing about a missing setting. All
staff numbers above now get their codes at your address, and the login screens
ask for the email too. To see codes on the screen again, empty
`LOGIN_CODE_SENDER=`.

## 7. Test checklist

Go to the Dev server only when each line works, or you have decided it can wait.

**Web shop**
- [ ] The menu opens, in English and Telugu, on the PC and on a phone.
- [ ] A takeaway order and a delivery order can be placed. The bill on the
      screen adds up.
- [ ] A pincode other than 524201 is refused for delivery.
- [ ] After a reload, the order still shows its progress.
- [ ] A customer can cancel only for the first minutes.

**Website** (<http://localhost:8080/site/demo-dosa-house>)
- [ ] Story, menu, hours, address and phone show, in English and Telugu, on the
      PC and on a phone.
- [ ] "Order online" opens the web shop in the same language.
- [ ] After the owner changes a price in the staff app, a reload shows it here.

**RK Family Dhaba** (<http://localhost:8080/r/rkdhaba>)
- [ ] A delivery order for area Musunuru or Kavali adds 40 rupees, and is free from
      599 rupees. An order under 149 rupees is refused.
- [ ] The cashier accepts it in the staff app (restaurant `rkdhaba`), the chef marks
      it ready.
- [ ] Before going live: every price, veg mark, hour and delivery charge comes from the
      restaurant, and the "Test page" notice is gone.

**Staff app**
- [ ] The owner sees orders, sales, the menu and the activity list.
- [ ] The owner changes a price; the web shop shows it after a reload.
- [ ] The cashier takes a phone order, and accepts and rejects orders.
- [ ] The chef sees the order **without prices** and marks it ready.
- [ ] The cashier assigns a delivery person. That person sees only their own
      order, collects the money and marks it delivered.
- [ ] The owner switches a staff member off, and that person is logged out.
- [ ] The new owner and new cashier activate with the codes from step 3.

**Chat** (test page, then Telegram if you connect it)
- [ ] A Telugu order goes through: the bill is right, nothing is ordered before
      "yes", and the order appears for the cashier.
- [ ] The same with your voice.
- [ ] The customer hears when the order is accepted, ready and on the way.
- [ ] The owner asks for today's sales, and changes a price only after "yes".
- [ ] The chef sees orders in chat without prices.
- [ ] "Talk to the manager" appears under Chats in the web shop (log in there as
      the cashier). You answer, and the assistant stays quiet until you hand back.
- [ ] Ten sentences your real customers would say. Note each one it gets wrong.

**Stock, staff and tables** (what each part does: [guide](restaurant-operations.md))
- [ ] Order one Paneer Butter Masala and accept it. Paneer now shows as low under
      Manage > Stock.
- [ ] The manager taps "Order everything that is low". Only the owner can confirm
      that order. After "Goods came in" the stock is right.
- [ ] Only the owner sees bought prices. Look as manager, cashier and chef too.
- [ ] The chef clocks in and out under More > My work, and finishes a task.
- [ ] A customer books a table in the web shop, the cashier confirms it, and the
      customer sees that.

**Add-ons** (all off at first; what each one does: [guide](add-ons.md))
- [ ] The cashier sees no Tables tab. The owner switches on "Orders at the table" under
      Manage > Add-ons, the cashier logs in again, and the tab is there.
- [ ] Order at a table twice, print both kitchen tickets, take one dish off. The kitchen
      sees what was cancelled. Split the bill, and pay one half by cash and one by UPI.
- [ ] Set the web shop address to `http://<your IPv4 address>:8080` and allow guests to
      order. Scan a table's code with another phone, order, and accept it in the app.
- [ ] With your own UPI id, the QR code opens your UPI app with the right name and the
      exact amount. Pay Rs.1 to check it.
- [ ] The cashier wants to give 20% off and needs a code. The manager's own limit is 10%,
      so the owner makes it.
- [ ] Open the cash drawer, take a cash order, close the day with Rs.50 too little. The
      owner sees Rs.50 missing; the cashier does not.
- [ ] Download the menu file in the web shop, change one price in Excel, load it again.
- [ ] Use a coupon and points on one bill. The printed bill shows both.
- [ ] Switch everything off again: the app looks as before.

**Payment and refunds** (test payment, no real money)
- [ ] A web order with "Pay online now" can be accepted only after it is paid.
- [ ] Refusing a paid order sends the money back by itself.
- [ ] The owner refunds one dish of a delivered order; the credit note is right.

**Orders without internet**
- [ ] Log in as cashier, open "Take order" once, then switch off the phone's Wi-Fi and
      mobile data. Take an order and print it. Switch Wi-Fi on: the order appears
      once in the list, and its kitchen ticket is not printed again.
- [ ] Do the same, but change the dish's price on another phone before switching
      Wi-Fi on. The owner finds the order under Offline orders and decides.

**Reports**
- [ ] Sales for today add up with the orders you made. A saved file opens in Excel.

**Printing**
- [ ] A kitchen ticket prints once, without prices, with the order note.
- [ ] A bill prints with the right totals, GST and invoice number.
- [ ] With the printer off, the app says so; Retry prints it later.

**Login by email**
- [ ] The code arrives within a minute, not in spam, and works once.
- [ ] A wrong code is refused.
- [ ] Another email address for a staff number gets no code.

**Safety**
- [ ] After restarting the PC, orders are still there.
- [ ] Your accountant has checked a printed GST bill.

Not possible yet, and not needed for this test: real online payment, real WhatsApp,
WhatsApp and SMS codes, saving an email for a customer who first ordered by phone, and
creating a real restaurant.

## If something fails

| You see | Do this |
|---|---|
| "the local Supabase is not running" | Start Docker Desktop, then step 2's `start` command |
| Port already in use | Another program uses 8080, 8787, 8788 or 55320 to 55329; close it |
| "belongs to another project on this computer" | `.env` points to another project's database. Nothing was changed there. Do step 2, then change `54322` to `55322` in both lines of `.env` and run `npm run local:setup` again |
| The phone cannot open `/health` | Same Wi-Fi? Firewall allowed for private networks? Address changed? |
| `LOGIN_CODE_SENDER=email also needs ...` | That line in `.env` is empty |
| "the code could not be emailed" | Check the ZeptoMail password and that the sender's domain is verified |
| `restaurent ... already exists` | Send the message here, do not delete anything |
