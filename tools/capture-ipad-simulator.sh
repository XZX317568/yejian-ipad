#!/usr/bin/env bash
# Run on macOS / GitHub-hosted macOS runner after building the v6 simulator app.
# Executes YejianUITests/IPadRotationTests to verify WKWebView mount, local
# yejian-server readiness, and portrait <-> landscape rotation without crashes.
set -euo pipefail

APP="${1:?path to Yejian.app is required}"
OUT="${2:?artifact directory is required}"
BUILD="${3:?Xcode derived data directory is required}"
BUNDLE="app.yejian.reader.rust"

if [[ ! -d "$APP" ]]; then
  echo "::error::Missing simulator app bundle: $APP" >&2
  exit 1
fi
if [[ ! -f "$APP/web-ui/index.html" || ! -f "$APP/web-ui/js/app.js" ]]; then
  echo "::error::Bundled web-ui assets missing inside $APP/web-ui" >&2
  exit 1
fi

mkdir -p "$OUT"
OUT="$(cd "$OUT" && pwd)"

DEVICE="$(xcrun simctl list devices available -j | python3 -c '
import json, sys
devices = [d for runtime in json.load(sys.stdin)["devices"].values() for d in runtime]
ipads = [d for d in devices if "iPad" in d["name"]]
if not ipads:
    raise SystemExit("No available iPad simulator found")
preferred = (
    next((d for d in ipads if "Air" in d["name"] and "11-inch" in d["name"]), None)
    or next((d for d in ipads if "Air" in d["name"]), None)
    or next((d for d in ipads if "11-inch" in d["name"] and "Pro" in d["name"]), None)
    or ipads[0]
)
print(preferred["udid"])
')"

collect() {
  local status=$?
  trap - EXIT
  xcrun simctl spawn "$DEVICE" log show --style compact --last 10m \
    --predicate 'process == "Yejian"' > "$OUT/system-log.txt" 2>&1 || true
  if [[ "$status" -ne 0 ]]; then
    xcrun simctl io "$DEVICE" screenshot "$OUT/failure.png" || true
    if [[ -f "$OUT/rotation-tests.log" ]]; then
      tail -n 100 "$OUT/rotation-tests.log" || true
    fi
  fi
  xcrun simctl terminate "$DEVICE" "$BUNDLE" 2>/dev/null || true
  xcrun simctl shutdown "$DEVICE" || true
  exit "$status"
}
trap collect EXIT

xcrun simctl boot "$DEVICE"
xcrun simctl bootstatus "$DEVICE" -b
xcrun simctl status_bar "$DEVICE" override --time 9:41 --batteryState charged --batteryLevel 100
xcrun simctl install "$DEVICE" "$APP"
printf '%s\n' "$DEVICE" > "$OUT/device.txt"

# Exercise real WKWebView startup and iPad rotation with XCTest.
xcodebuild -project rust-reader/platform/ios/Yejian.xcodeproj -scheme Yejian \
  -configuration Debug -sdk iphonesimulator -destination "id=$DEVICE" \
  -derivedDataPath "$BUILD" -parallel-testing-enabled NO \
  -maximum-concurrent-test-simulator-destinations 1 \
  -only-testing:YejianUITests/IPadRotationTests \
  test-without-building CODE_SIGN_IDENTITY=- 2>&1 | tee "$OUT/rotation-tests.log"

RUNNER_CONTAINER="$(xcrun simctl get_app_container "$DEVICE" app.yejian.reader.uitests.xctrunner data)"
for artifact in v6-portrait.png v6-landscape.png v6-smoke.json; do
  SRC="$RUNNER_CONTAINER/Documents/$artifact"
  if [[ ! -f "$SRC" ]]; then
    echo "::error::Expected UI test artifact missing: $SRC" >&2
    exit 1
  fi
  cp "$SRC" "$OUT/$artifact"
done

echo "Captured v6 iPad simulator smoke artifacts in $OUT"
