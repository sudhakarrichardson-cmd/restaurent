# Android app — Flutter (owner/staff only)

Restaurant-side app for owner/manager/cashier/chef/delivery. Customers never
install it (web + WhatsApp/Telegram). Android only in v1; iOS later (D12).
UI system: Ruchi Counter, Counter density + Kitchen dark mode (§19).

**Status: UNRUN placeholder.** The Flutter/Dart SDK is not installed on the
build VM, so nothing here has been compiled or analysed. `lib/main.dart` is
a theme stub only (Ruchi Counter tokens from §19.4), not a generated project:
there is intentionally no `android/` folder until `flutter create` runs on a
machine with the SDK, so nobody mistakes this for a buildable app.

## Owner-machine setup (run once, on a machine with Flutter installed)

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
flutter pub get
flutter analyze
flutter test
flutter run                  # on a connected Android device/emulator
```

Note: `flutter create .` may offer to overwrite `lib/main.dart` /
`pubspec.yaml` — keep the versions in this repo (answer no / restore from
git) so the Ruchi Counter stub and pinned SDK constraint survive.

## Phase 0 / slice scope for this app

- Phase 0 spike: Bluetooth 80mm ESC/POS print from Flutter (KOT + bill),
  FCM push receipt. No other feature code.
- First slice (§18.11): activation code + OTP login, cashier accept queue,
  chef KOT queue (price-free by construction), delivery assigned view
  (address + collect amount only), owner menu/price edit + daily sales.
- Offline sync is a separate gated phase; v1 slice is online-first with a
  visible sync pill (§19.3) showing connection state.
