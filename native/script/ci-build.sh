#!/usr/bin/env bash
# CI entry point for the macOS runner: DroverKit tests, the apps' logic suites (menu bar, macOS, iOS, watchOS),
# project generation, one unsigned build per scheme, chrome extension tests. Keeps going after a failure and exits non-zero at the end if anything failed.
# ci-build.sh [all|tests|mac|ios]: all (the default) runs everything; the other three are the same work in parts
# that can run side by side: tests (every suite, no Xcode project), mac (the macOS schemes), ios (the iOS and
# watchOS schemes).
set -euo pipefail
cd "$(dirname "$0")/.."

part=${1:-all}
case "$part" in all|tests|mac|ios) ;; *) echo "usage: ci-build.sh [all|tests|mac|ios]" >&2; exit 2 ;; esac
want() { [ "$part" = all ] || [ "$part" = "$1" ]; }

failed=()
summary=()
record() { # name status
  summary+=("$(printf '%-40s %s' "$1" "$2")")
  [ "$2" = "ok" ] || [ "$2" = "skipped" ] || failed+=("$1")
}

if want tests; then
echo "== swift test (DroverKit)"
if swift test --package-path Packages/DroverKit; then record "DroverKit tests" ok; else record "DroverKit tests" FAIL; fi

echo "== swift test (menu bar logic)"
if [ -f Apps/MenuBar/Package.swift ]; then
  if swift test --package-path Apps/MenuBar; then record "MenuBar tests" ok; else record "MenuBar tests" FAIL; fi
else
  record "MenuBar tests" skipped
fi

# The apps' logic suites are swiftc-built executables (no XCTest, no Xcode license): Foundation-only logic plus, for
# macOS, every source but the @main entry. They compile against the selected Xcode's macOS SDK, so the SDK always
# matches the compiler (the Command Line Tools SDK can be built by another compiler version than the newest Xcode's).
DROVER_MACOS_SDK="$(xcrun --sdk macosx --show-sdk-path 2>/dev/null || true)"
[ -n "$DROVER_MACOS_SDK" ] && export DROVER_MACOS_SDK
logic_suite() { # name script
  echo "== $1"
  if [ ! -x "$2" ] && [ ! -f "$2" ]; then record "$1" skipped; return; fi
  if bash "$2"; then record "$1" ok; else record "$1" FAIL; fi
}
logic_suite "macOS logic tests" Apps/macOS/tools/test.sh
logic_suite "iOS logic tests" Apps/iOS/Tests/run-logic-tests.sh
logic_suite "watchOS logic tests" Apps/watchOS/Tests/run-logic-tests.sh
fi

if want mac || want ios; then
echo "== generate project"
script/generate.sh

PROJECT=Drover.xcodeproj
schemes=$(xcodebuild -list -json -project "$PROJECT" | python3 -c '
import json, sys
d = json.load(sys.stdin)["project"]
for s in d.get("schemes", []):
    print(s)
')

while IFS= read -r scheme; do
  [ -n "$scheme" ] || continue
  # Swift package schemes (DroverKit, MenuBarCore) are covered by the swift test steps above and have no app platform.
  case "$scheme" in DroverKit*|MenuBarCore*|*-Package) echo "== skip package scheme $scheme"; continue ;; esac
  platform=$(xcodebuild -showBuildSettings -json -scheme "$scheme" -project "$PROJECT" 2>/dev/null | python3 -c '
import json, sys
for entry in json.load(sys.stdin):
    s = entry.get("buildSettings", {})
    print(s.get("PLATFORM_NAME") or s.get("SDKROOT") or "")
    break
' || true)
  case "$platform" in
    macosx*)   dest="generic/platform=macOS" ;;
    iphoneos*) dest="generic/platform=iOS" ;;
    watchos*)  dest="generic/platform=watchOS" ;;
    *) echo "== $scheme: unknown platform '$platform'"; record "$scheme" "FAIL (platform)"; continue ;;
  esac
  # Each scheme belongs to one part: the macOS ones to mac, the iOS and watchOS ones to ios.
  case "$platform" in macosx*) want mac || continue ;; *) want ios || continue ;; esac
  echo "== build $scheme ($dest)"
  log=$(mktemp)
  # No index store: nothing reads it after a CI build, and writing it costs compile time.
  flags=(CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO CODE_SIGN_IDENTITY="" COMPILER_INDEX_STORE_ENABLE=NO -skipPackagePluginValidation)
  if xcodebuild build -project "$PROJECT" -scheme "$scheme" -destination "$dest" "${flags[@]}" >"$log" 2>&1; then
    record "$scheme ($dest)" ok
  else
    # The compiler errors sit far above the tail, so print them explicitly.
    grep -E 'error:|xcodebuild: error' "$log" | sort -u | head -40 || true
    head -n 30 <(grep -A12 'Unable to find a destination' "$log" || true)
    tail -n 40 "$log"
    record "$scheme ($dest)" FAIL
  fi
  rm -f "$log"
done <<< "$schemes"
fi

if want tests; then
echo "== chrome extension tests"
if [ -d Extensions/chrome/test ] && command -v node >/dev/null; then
  if node --test 'Extensions/chrome/test/**/*.test.js'; then record "chrome tests" ok; else record "chrome tests" FAIL; fi
else
  echo "no Extensions/chrome/test (or no node), skipping"
  record "chrome tests" skipped
fi
fi

echo
echo "== summary ($part)"
printf '%s\n' "${summary[@]}"
if [ "${#failed[@]}" -gt 0 ]; then
  echo "FAILED: ${failed[*]}"
  exit 1
fi
echo "all ok"
