#!/usr/bin/env bash
# Phase 1 checklist on a running Android emulator. Used by the "emulator" job
# in .github/workflows/ci.yml. Needs adb, flutter, node 22 and an empty test
# Supabase on 127.0.0.1:54322 (postgres/postgres). No mail leaves the computer.
#   bash scripts/emulator-test.sh <results folder>
set -euo pipefail
cd "$(dirname "$0")/.."
out=$(mkdir -p "$1" && cd "$1" && pwd)
logs=$(mktemp -d)

# The throwaway database's port, not the 55322 of a real PC.
export LOCAL_DB_PORT=54322

# Server and database, set up with the same command as on the user's computer.
node scripts/local-setup.mjs > "$logs/first.txt"
sed -i -e 's/^LOGIN_CODE_SENDER=.*/LOGIN_CODE_SENDER=email/' \
  -e 's/^SMTP_HOST=.*/SMTP_HOST=127.0.0.1/' -e 's/^SMTP_PORT=.*/SMTP_PORT=2525/' \
  -e 's/^SMTP_PASSWORD=.*/SMTP_PASSWORD=stand-in/' \
  -e 's/^EMAIL_FROM=.*/EMAIL_FROM=login@example.com/' \
  -e 's/^DEMO_LOGIN_EMAIL=.*/DEMO_LOGIN_EMAIL=staff@example.com/' .env
node scripts/local-setup.mjs --reset > "$logs/setup.txt"
code() { awk -v who="new $1:" 'index($0, who) { print $3 }' "$logs/setup.txt"; }

node scripts/phone-test-helper.mjs "$out" &
CORE_API_RATE_PER_MINUTE=6000 CORE_AUTH_RATE_PER_MINUTE=300 npm run -s dev:core > "$logs/core.log" 2>&1 &
trap 'cp "$logs/core.log" "$out/server-log.txt"; kill $(jobs -p) 2>/dev/null || true' EXIT
curl -sf --retry 30 --retry-delay 1 --retry-connrefused http://127.0.0.1:8787/health

adb shell settings put secure show_ime_with_hard_keyboard 0
for s in window_animation_scale transition_animation_scale animator_duration_scale; do
  adb shell settings put global "$s" 0
done

bad=0
cd apps/android
flutter build apk --debug
cp build/app/outputs/flutter-apk/app-debug.apk "$logs/normal.apk"
flutter test integration_test/phase1_test.dart -d emulator-5554 \
  --dart-define=INVITE_CODE="$(code cashier)" --dart-define=OWNER_CODE="$(code owner)" || bad=1
cd ../..
node scripts/emulator-by-hand.mjs "$logs/normal.apk" "$out" || bad=1
exit $bad
