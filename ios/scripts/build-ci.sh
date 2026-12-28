#!/bin/bash
# One derived data directory per run. Share package downloads, never overlap writers.
set -euo pipefail
dd="${2:?expected a derived data directory}"
# Simulator builds hold every architecture unless a pull request asks for Apple chips only (ios.yml); device builds
# never change. The nightly run, manual runs and release builds leave this unset.
only="${IOS_SIMULATOR_ARCHS:-}"
case "$only" in "" | arm64) ;; *) echo "IOS_SIMULATOR_ARCHS is arm64 or unset, not: $only" >&2; exit 2 ;; esac
build() {
  local archs=()
  if [ "$2" = "iOS Simulator" ] && [ -n "$only" ]; then archs=("ARCHS=$only"); fi
  xcodebuild "${3:-build}" -project ios/ToolrollCompanion.xcodeproj -scheme ToolrollCompanion \
    -configuration "$1" -destination "generic/platform=$2" -derivedDataPath "$dd" \
    -onlyUsePackageVersionsFromResolvedFile ONLY_ACTIVE_ARCH=NO CODE_SIGNING_ALLOWED=NO \
    ${archs[@]+"${archs[@]}"}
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
