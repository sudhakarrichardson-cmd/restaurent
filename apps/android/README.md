# Android app — Flutter (owner/staff only)

Restaurant-side app for owner/manager/cashier/chef/delivery. Customers never
install it (web + WhatsApp/Telegram). Android only in v1; iOS later (D12).
UI system: Ruchi Counter (§19) — paper `#FFF8F0`, ink `#1C1917`, terracotta
`#9A3412` (tenant seed colour from `get_tenant_config` public config
`branding.primary_color`, when present, overrides primary only),
48–64dp targets, Kitchen dark mode for chef, Noto Sans Telugu intended
(font files not bundled yet — see below).

**Status: UNCOMPILED.** The Flutter/Dart SDK is not installed on the build
VM, so nothing here has been compiled, analysed, or run. Code is written to
compile with zero pub dependencies (HTTP via `dart:io` HttpClient), but the
first `flutter analyze/test/run` happens on the owner machine. There is
intentionally no `android/` folder until `flutter create` runs there.

## What's built (first slice)

- `lib/theme/ruchi_theme.dart` — Ruchi tokens, light + kitchen-dark themes.
- `lib/api/` — `RestaurantApi`: `POST {base}/api/tools/:tool`, envelope
  `{ok,data}` / `{ok,error:{code,message}}`, Bearer token. Models match the
  **actual backend** (`services/core-mcp/src/tools.mjs`, camelCase:
  `orderId`, `totalPaise`, flat `menu_browse` items, KOT addons as
  `[{name}]`); the only snake_case parsed is inside stored blobs the
  backend passes through (public tenant config, order `quote` snapshot).
  Money is integer paise, Indian grouping.
- `lib/screens/` — activation (restaurant slug + phone + 16-char
  `XXXX-XXXX-XXXX-XXXX` code; OTP requested first, then redeem — see
  flow below; QR placeholder dialog, no scanner plugin yet), OTP login
  for returning staff (dev backend `devOtp` auto-filled), role routing
  (owner: dashboard/menu/orders; manager+cashier: orders; chef: KOT dark,
  price-free; delivery: address + collect amount only), settings
  (base URL + restaurant slug + printer address + logout/reset).
- `lib/printer/` — pure-Dart ESC/POS builder (80mm, 48 cols), KOT document
  (price-free by construction — no price fields exist), bill document
  (GST CGST/SGST/IGST breakup, footer `Powered by PlotFarms.com`),
  transport abstraction: fake (tests/preview) + MethodChannel stub.
- `test/` — ESC/POS byte assertions (init/cut sequences, KOT contains no
  price markers, bill GST/footer), money formatting, activation grouping,
  backend-shape parsing (fixtures mirror `tools.mjs` responses).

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
- `POST /api/auth/otp/request` `{phone, tenantSlug}` ->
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

Known gaps (honest):
- **Bill GSTIN/invoice number**: `order_queue` rows carry `items[]` +
  the stored `quote` snapshot, so the cashier bill prints lines and the
  CGST/SGST/IGST breakup from that snapshot (never recomputed). No
  GSTIN/invoice number is in the row, so those lines are omitted.
- **No persistence**: token, device credential, `deviceInstallationId`,
  base URL, slug, printer address are in-memory; app restart = OTP
  login again (new `deviceInstallationId`) and re-enter settings.
  Secure storage plugin lands at packaging.
- **Bluetooth print handler**: Dart side done; Kotlin SPP handler not yet
  written (no `android/` folder). Until then, print = on-screen preview,
  or a clear "handler not installed" dialog — never a fake success.
- **QR scan, FCM push, offline sync**: not in this slice (offline is a
  separate gated phase; sync pill shows Online/DEMO only).

## Owner-machine setup + exact commands

```bash
flutter --version            # expect Flutter stable, Dart 3.x
cd apps/android
# Generate platform folders around the existing lib/ + pubspec.yaml.
# PACKAGE-ID GATE (D1): the application/package id is chosen ONCE and
# cannot change after first store submission. Do NOT enrol signing keys,
# create a Play listing, or submit anything with a placeholder id.
# Final name/branding (D1) must be approved first; a spike build generated
# before then is debug/sideload only and its throwaway id (below) must be
# replaced before any release build.
flutter create --platforms=android --org com.plotfarms --project-name restaurent .
# If flutter create overwrites lib/main.dart / pubspec.yaml, restore from git:
git checkout -- lib/main.dart pubspec.yaml   # (from repo root paths as needed)
flutter pub get
flutter analyze
flutter test
flutter run                  # emulator or connected device
```

Backend for the run: Core on `http://10.0.2.2:8787` (emulator default,
pre-filled). Physical phone: same Wi-Fi, Settings → base URL =
`http://<PC LAN IP>:8787`. Cleartext HTTP to a LAN IP needs
`android:usesCleartextTraffic="true"` in the generated manifest for dev
builds (remove/restrict for production HTTPS).

## AndroidManifest entries required (after flutter create)

In `android/app/src/main/AndroidManifest.xml`, inside `<manifest>`:

```xml
<uses-permission android:name="android.permission.INTERNET"/>
<!-- Bluetooth printer (80mm ESC/POS) -->
<uses-permission android:name="android.permission.BLUETOOTH"
    android:maxSdkVersion="30"/>
<uses-permission android:name="android.permission.BLUETOOTH_ADMIN"
    android:maxSdkVersion="30"/>
<uses-permission android:name="android.permission.BLUETOOTH_CONNECT"/>
<!-- Only if scanning for unpaired printers; paired-device print needs
     BLUETOOTH_CONNECT only. Nearby-devices permission, no Location. -->
<uses-permission android:name="android.permission.BLUETOOTH_SCAN"
    android:usesPermissionFlags="neverForLocation"/>
```

Runtime: request `BLUETOOTH_CONNECT` (Android 12+) before printing.
Note from VegiStore BT802 experience: do NOT call `cancelDiscovery()`
without scan permission — it throws and looks like a print-permission bug.

## Kotlin printer handler contract (to add in MainActivity)

Channel `plotfarms/printer`, method `printBytes`,
args `{address: String (MAC), bytes: ByteArray}` → success `null` or
error. Implementation: `BluetoothAdapter.getRemoteDevice(address)`,
RFCOMM socket UUID `00001101-0000-1000-8000-00805F9B34FB`, write bytes in
chunks, flush, close; run off the UI thread; surface IOException as
PlatformException. Dart stub already handles MissingPlugin/Platform errors.

## Physical printer test steps (owner, 80mm BT printer)

1. Pair printer in Android Bluetooth settings; note its MAC address.
2. App → Settings → enter printer MAC → Save.
3. Chef login → KOT card → print icon. Expect: big `KOT`, order number,
   `qty x item` lines, addons/notes, **no prices anywhere**, paper cut.
4. Cashier login → order → print icon. Expect bill with totals, collect
   amount, `Powered by PlotFarms.com` footer, cut. (GST lines appear once
   backend supplies tax fields — see gap above.)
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
