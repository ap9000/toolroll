#!/bin/bash
# Before swift build/test on macOS:
#   Offline/local vendor dir:
#     bash mac/scripts/seed-ghostty.sh /path/to/vendor-ghostty [SwiftPM-cache]
#   Checksum-verified download (CI runners):
#     bash mac/scripts/seed-ghostty.sh --fetch [SwiftPM-cache]
# Restore the other locked SwiftPM repositories, including DisplayLink, from
# the ordinary CI cache. Use --force-resolved-versions and, for a custom
# cache, --cache-path with that same directory. SwiftPM still verifies the
# wrapper's binaryTarget checksum. These cache keys are for Xcode 26.
set -euo pipefail

mode="${1:?Supply /path/to/vendor-ghostty or --fetch}"
cache="${2:-$HOME/Library/Caches/org.swift.swiftpm}"
tag="2.2.2026120701"
revision="54ceb7386c124b215b90793d21d7157bfac7e797"
sha="a80aeef0fe520f19d394a0cb692ec02070e7a63987d6fc3305d7bb1ca6dc97aa"
repo_url="https://github.com/Lakr233/libghostty-spm.git"
artifact_url="https://github.com/Lakr233/libghostty-spm/releases/download/upstream.e92100b9874c/GhosttyKit.xcframework.zip"
key="https___github_com_Lakr233_libghostty_spm_releases_download_upstream_e92100b9874c_GhosttyKit_xcframework_zip"

mkdir -p "$cache/artifacts" "$cache/repositories"
stage="$(mktemp -d "$cache/ghostty.XXXXXXXX")"
trap 'rm -rf "$stage"' EXIT

artifact_dest="$cache/artifacts/$key"
repo="$cache/repositories/libghostty-spm-97da710c"

verify_artifact() {
  local dir="$1"
  local file="$2"
  (cd "$dir" && printf '%s  %s\n' "$sha" "$file" | shasum -a 256 -c -)
}

if [[ "$mode" == "--fetch" ]]; then
  if [[ -f "$artifact_dest" ]] && verify_artifact "$cache/artifacts" "$key" >/dev/null 2>&1; then
    echo "GhosttyKit xcframework cache hit (SHA-256 verified)."
  else
    echo "Downloading pinned GhosttyKit.xcframework.zip..."
    curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 \
      --retry 3 --retry-delay 2 \
      --output "$stage/$key" "$artifact_url"
    verify_artifact "$stage" "$key"
    mv -f "$stage/$key" "$artifact_dest"
  fi
  if [[ ! -e "$repo" ]]; then
    git clone --bare --no-tags --depth 1 --branch "$tag" "$repo_url" "$stage/source"
    git --git-dir="$stage/source" fetch --no-tags --depth 1 origin "refs/tags/$tag:refs/tags/$tag"
    [[ "$(git --git-dir="$stage/source" rev-parse "refs/tags/$tag^{commit}")" == "$revision" ]]
    mv "$stage/source" "$repo"
  fi
  [[ "$(git --git-dir="$repo" rev-parse "refs/tags/$tag^{commit}")" == "$revision" ]]
else
  vendor="$mode"
  cp "$vendor/GhosttyKit.xcframework.zip" "$stage/$key"
  verify_artifact "$stage" "$key"
  if [[ ! -e "$repo" ]]; then
    git clone --bare --no-local "$vendor/libghostty-spm" "$stage/source"
    git --git-dir="$stage/source" remote set-url origin "$repo_url"
    [[ "$(git --git-dir="$stage/source" rev-parse "refs/tags/$tag^{commit}")" == "$revision" ]]
    mv "$stage/source" "$repo"
  fi
  [[ "$(git --git-dir="$repo" rev-parse "refs/tags/$tag^{commit}")" == "$revision" ]]
  mv -f "$stage/$key" "$artifact_dest"
fi
