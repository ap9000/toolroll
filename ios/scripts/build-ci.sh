#!/bin/bash
# One derived data directory per run. Share package downloads, never overlap writers.
set -euo pipefail
dd="${2:?expected a derived data directory}"
build() {
  xcodebuild "${3:-build}" -project ios/ToolrollCompanion.xcodeproj -scheme ToolrollCompanion \
    -configuration "$1" -destination "generic/platform=$2" -derivedDataPath "$dd" \
    -onlyUsePackageVersionsFromResolvedFile ONLY_ACTIVE_ARCH=NO CODE_SIGNING_ALLOWED=NO
}

case "$1" in
  debug)
    build Debug "iOS Simulator" build-for-testing
    ;;
  release)
    build Release "iOS Simulator"
    app="$dd/Build/Products/Release-iphonesimulator/ToolrollCompanion.app"
    test -f "$app/PrivacyInfo.xcprivacy"
    ios/scripts/check-release-hooks.sh "$app"
    ;;
  device)
    build Debug iOS
    ios/scripts/check-release-hooks.sh --device-debug "$dd/Build/Products/Debug-iphoneos/ToolrollCompanion.app"
    ;;
  *) exit 2 ;;
esac
