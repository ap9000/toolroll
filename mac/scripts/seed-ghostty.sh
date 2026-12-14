#!/bin/bash
# Before swift build/test on macOS (including CI), run
#   bash scripts/seed-ghostty.sh /path/to/vendor-ghostty [SwiftPM-cache]
# Restore the other locked SwiftPM repositories, including DisplayLink, from
# the ordinary CI cache. Use --force-resolved-versions and, for a custom
# cache, --cache-path with that same directory. SwiftPM still verifies the
# wrapper's binaryTarget checksum. These cache keys are for Xcode 26.
set -euo pipefail
vendor="${1:?Supply the directory containing libghostty-spm and GhosttyKit.xcframework.zip}"
cache="${2:-$HOME/Library/Caches/org.swift.swiftpm}"
revision=54ceb7386c124b215b90793d21d7157bfac7e797
sha=a80aeef0fe520f19d394a0cb692ec02070e7a63987d6fc3305d7bb1ca6dc97aa
key=https___github_com_Lakr233_libghostty_spm_releases_download_upstream_e92100b9874c_GhosttyKit_xcframework_zip
mkdir -p "$cache/artifacts" "$cache/repositories"
stage="$(mktemp -d "$cache/ghostty.XXXXXXXX")"
trap 'rm -rf "$stage"' EXIT
cp "$vendor/GhosttyKit.xcframework.zip" "$stage/$key"
(cd "$stage" && printf '%s  %s\n' "$sha" "$key" | shasum -a 256 -c -)
repo="$cache/repositories/libghostty-spm-97da710c"
if [[ ! -e "$repo" ]]; then
  git clone --bare --no-local "$vendor/libghostty-spm" "$stage/source"
  git --git-dir="$stage/source" remote set-url origin https://github.com/Lakr233/libghostty-spm.git
  [[ "$(git --git-dir="$stage/source" rev-parse 'refs/tags/2.2.2026120701^{commit}')" == "$revision" ]]
  mv "$stage/source" "$repo"
fi
[[ "$(git --git-dir="$repo" rev-parse 'refs/tags/2.2.2026120701^{commit}')" == "$revision" ]]
mv -f "$stage/$key" "$cache/artifacts/$key"
