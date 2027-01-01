# Android app — Flutter (owner/staff only)

Restaurant-side app for owner/manager/cashier/chef/delivery. Customers never
install it (web + WhatsApp/Telegram). Android only in v1; iOS later (D12).
UI system: Ruchi Counter (§19) — paper `#FFF8F0`, ink `#1C1917`, terracotta
`#9A3412` (tenant seed colour from `get_tenant_config` public config
`branding.primary_color`, when present, overrides primary only),
48–64dp targets, Kitchen dark mode for chef, Noto Sans Telugu intended
(font files not bundled yet — see below).

**Status:** compiles, analysed and tested with Flutter 3.50.4. The full demo
(accept, KOT, cook, assign, bill, collect, deliver) runs through the real
screens in `test/core_flow_test.dart`. **Not yet tested on a physical phone or
Bluetooth printer.** Zero pub dependencies.

## What's built (first slice)

- `lib/theme/ruchi_theme.dart` — Ruchi tokens, light + kitchen-dark themes.
- `lib/api/` — `RestaurantApi`: `POST {base}/api/tools/:tool`, envelope
  `{ok,data}` / `{ok,error:{code,message}}`, Bearer token. Models match the
  **actual backend** (`services/core-mcp/src/tools.mjs`, camelCase:
  `orderId`, `totalPaise`, flat `menu_browse` items, KOT addons as
  `[{name}]`); the only snake_case parsed is inside stored blobs the
  backend passes through (public tenant config, order `quote` snapshot).
  Money is integer paise, Indian grouping.
- `lib/screens/`: activation and OTP login; owner (dashboard, menu, orders,
  take order, manage), manager and cashier (orders, take order; manager also
  staff), chef (price-free, dark), delivery (address, call, map, collect).
  `order_actions.dart` decides which buttons an order shows; the server
  still decides what is allowed.
- `lib/state/app_session.dart`: login and settings, saved encrypted with an
  Android Keystore key. Logins end after 12 hours.
- `lib/state/kot_auto_printer.dart`: prints each KOT once, on the one phone
  where it is switched on, while the app is open.
- `lib/printer/`: ESC/POS builder (80mm, 48 columns), KOT without price
  fields, GST bill (tax invoice, bill of supply, or plain bill).
- `android/.../`: `BluetoothPrinter.kt`, `SecureStore.kt`, `MainActivity.kt`.

- `lib/offline/`: orders taken without internet. `money.dart` is the same
  calculation as `packages/contracts/money.mjs`; both are tested with
  `money-vectors.json`.
- `lib/widgets/ops.dart` and the stock, work, bookings, refunds and reports
  screens: Phase 3 ([guide](../../docs/restaurant-operations.md)).
- `lib/screens/addons_screen.dart` and the tables, counter and offers screens:
  the add-ons ([guide](../../docs/add-ons.md)). `lib/printer/qr.dart` makes the
  QR codes.

Not built: QR scan, push notifications, Telugu fonts.

Tools called: `order_queue`, `order_accept` `{orderId}`, `order_reject`
`{orderId, reason}`, `kot_list`, `order_kitchen_update`
`{orderId, state: preparing|ready}`, `delivery_assigned_list`,
`order_delivery_update` `{orderId, state, reason?}`, `menu_browse`
(owner list, flat `items[]` with `isAvailable`), `menu_item_update`
`{itemId, pricePaise}`, `menu_item_availability_set`
`{itemId, isAvailable}`, `daily_sales` `{date}` (returns `date`,
`orderCount`, `grossPaise`, `byState[]`, `collectedPaise`, `byMethod[]`
— no net/GST/online/outstanding split, dashboard shows only these),
`get_tenant_config` (loaded after login for restaurant name/branding).

Auth (actual backend, `server.mjs`):
- `POST /api/auth/otp/request` `{phone, tenantSlug, email?, purpose?}`
  (`EMAIL_REQUIRED` when codes go by email) ->
  `{sent, phone, tenantSlug, expiresInMinutes, devOtp?}` (`devOtp`
  non-production only).
- `POST /api/auth/otp/verify` `{phone, tenantSlug, code}` ->
  `{token, expiresAt, role, tenantSlug, branchId, actorId, customerId}`.
  The backend also logs customers in here; the app rejects non-staff
  roles (customers use web/WhatsApp).
- `POST /api/auth/activation/redeem`
  `{code, phone, otp, deviceInstallationId}` — request the OTP first.
  Owner/staff-invite code: OTP consumed, membership minted, returns
  `{token, expiresAt, role, branchId, actorId, deviceCredential,
  deviceInstallationId}`. Reusable restaurant/demo code: returns
  `{codeType, tenantId, branchId}`, mints nothing and does **not**
  consume the OTP, so the app immediately calls otp/verify with the
  same OTP to log the existing member in. `deviceInstallationId` is
  generated on device (`android-<uuid>`).

## Run it

```bash
npm run dev:core                 # repository root
cd apps/android
flutter pub get && flutter analyze && flutter test
flutter run                      # emulator or connected phone
CORE_URL=http://127.0.0.1:8787 flutter test -j1 test/core_flow_test.dart test/operations_flow_test.dart
```

The emulator reaches Core at `http://10.0.2.2:8787` (the default). On a phone
on the same Wi-Fi, set `http://<PC LAN IP>:8787` in Settings. Plain http works
in debug builds only.

**Package id gate (D1):** `com.plotfarms.restaurent` and debug signing are
placeholders. The final name and id must be approved before any store upload;
the id cannot change afterwards.

## Physical printer test steps (owner, 80mm BT printer)

1. Pair printer in Android Bluetooth settings; note its MAC address.
2. App → Settings → Choose → pick the printer → Print a test page.
   Switch on "Print KOTs automatically on this phone", accept an order, and
   expect one KOT, once.
3. Chef login → KOT card → print icon. Expect: big `KOT`, order number,
   `qty x item` lines, addons/notes, **no prices anywhere**, paper cut.
4. Cashier login → order → print icon. Expect bill with totals, collect
   amount, `Powered by PlotFarms.com` footer, GSTIN, invoice number, cut.
5. Print twice back-to-back; check second print is not garbled and footer
   is not cut off (feed+cut is `ESC d 3` + `GS V 66 0`).
6. Telugu item names: check glyphs render. Bytes are UTF-8; if the
   printer garbles Telugu, that is a printer codepage limit — report the
   printer model; fallback (transliteration/codepage) is a follow-up,
   do not ship garbled KOTs to a kitchen.
7. Wrong MAC / printer off: expect a clear error dialog with preview,
   not a crash or silent success.

## Fonts (packaging step)

Add Noto Sans Telugu 400/500/600/700 (subsetted, OFL licence file) under
`assets/fonts/`, declare `fonts:` in `pubspec.yaml`, uncomment
`fontFamily: 'NotoSansTelugu'` in `lib/theme/ruchi_theme.dart`.
No runtime font download (§19.4).
