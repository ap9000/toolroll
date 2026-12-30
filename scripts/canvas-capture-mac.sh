#!/bin/bash
# Photograph a trusted checkout's debug demo windows. Run from a logged-in Mac with Screen Recording access.
# scripts/canvas-capture-mac.sh [--repo DIR] [--surface mac] [--cache-dir DIR] [--print-state-key]
set -euo pipefail
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
umask 077
fail() { printf 'error: %s\n' "$*" >&2; exit 1; }
root="$(cd "$(dirname "$0")/.." && pwd -P)"
repo="$root"
cache=""
print_key=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --repo) repo="${2:?}"; shift 2 ;;
    --surface) [ "${2:?}" = mac ] || fail "expected --surface mac"; shift 2 ;;
    --cache-dir) cache="${2:?}"; shift 2 ;;
    --print-state-key) print_key=1; shift ;;
    --help|-h) sed -n '2,3p' "$0"; exit 0 ;;
    *) fail "unknown argument $1" ;;
  esac
done
cd "$repo"
repo="$(pwd -P)"
manifest=.youi/screens/app.json
get() { plutil -extract "$1" raw -o - "$manifest"; }
[ "$(get schema)" = toolroll.app-screens/v1 ] || fail "check $manifest"
surface=""
for ((i=0; i<$(get surfaces); i++)); do
  if [ "$(get surfaces.$i.id)" = mac ]; then surface="surfaces.$i"; break; fi
done
[ -n "$surface" ] && [ "$(get "$surface.kind")" = mac ] || fail "no Mac surface in $manifest"
[ "$(get "$surface.paths")" = 2 ] && [ "$(get "$surface.paths.0")" = mac ] &&
  [ "$(get "$surface.paths.1")" = swift/ToolrollShared ] || fail "check the Mac surface paths"

tmp="$(mktemp -d "${TMPDIR:-/tmp}/canvas-mac.XXXXXXXX")"
pid=""
stop_demo() {
  if [ -n "$pid" ]; then
    kill "$pid" 2>/dev/null || : # already gone
    wait "$pid" 2>/dev/null || : # SIGTERM is expected
    pid=""
  fi
}
cleanup() { stop_demo; rm -rf "$tmp"; }
trap cleanup EXIT
trap 'exit 1' INT TERM

# Use Canvas's own Git reader, including its config checks and treatment of untracked files.
cat >"$tmp/main.swift" <<'SWIFT'
import Foundation
import CoreGraphics
if CommandLine.arguments.count == 3 {
    let pid = Int32(CommandLine.arguments[1])!
    let id = CGWindowID(CommandLine.arguments[2])!
    let info = CGWindowListCopyWindowInfo(.optionIncludingWindow, id) as? [[String: Any]]
    guard let window = info?.first, window[kCGWindowOwnerPID as String] as? Int32 == pid,
          window[kCGWindowIsOnscreen as String] as? Bool == true,
          window[kCGWindowLayer as String] as? Int == 0 else { exit(1) }
} else {
    let root = FileManager.default.currentDirectoryPath
    let key = CanvasStateKey.compute(projectRoot: root, pathspecs: ["mac", "swift/ToolrollShared"])
    guard key.hasPrefix("s-"), let head = HardenedGit.text(["rev-parse", "--short=10", "HEAD"], in: root) else { exit(1) }
    print(key, head)
}
SWIFT
core="$root/mac/Sources/ToolrollCore"
swiftc "$core/PipeDrain.swift" "$core/HardenedGit.swift" "$core/CanvasStateKey.swift" "$tmp/main.swift" -o "$tmp/inspect"
identity="$("$tmp/inspect")" || fail "could not read the checkout"
read -r key commit <<<"$identity"
if [ "$print_key" = 1 ]; then echo "$key"; exit; fi

hash="$(printf %s "$repo" | shasum -a 256 | cut -c1-12)"
cache="${cache:-$HOME/.cache/toolroll/canvas/$hash/app/mac}"
mkdir -p "$tmp/home" "$tmp/images"
echo "progress: Building the Mac demo"
swift build --package-path mac -c debug --product ToolrollApp
app="$(swift build --package-path mac -c debug --show-bin-path)/ToolrollApp"
now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
entries=""
for ((i=0; i<$(get "$surface.screens"); i++)); do
  screen="$surface.screens.$i"
  id="$(get "$screen.id")"
  [[ "$id" =~ ^[a-z0-9][a-z0-9-]*$ ]] || fail "bad screen id"
  [ "$(get "$screen.launch")" = 3 ] && [ "$(get "$screen.launch.0")" = --demo ] &&
    [ "$(get "$screen.launch.1")" = --screen ] || fail "expected a demo screen"
  route="$(get "$screen.launch.2")"
  [[ "$route" = home || "$route" =~ ^task:[a-zA-Z0-9_-]+$ ]] || fail "bad demo route"
  for ((j=0; j<$(get "$surface.appearances"); j++)); do
    appearance="$(get "$surface.appearances.$j")"
    [[ "$appearance" = light || "$appearance" = dark ]] || fail "bad appearance"
    echo "progress: Capturing $id ($appearance)"
    : >"$tmp/window"
    env -i PATH="$PATH" HOME="$tmp/home" CFFIXED_USER_HOME="$tmp/home" TMPDIR="$tmp" \
      "$app" --demo --screen "$route" --appearance "$appearance" -ApplePersistenceIgnoreState YES \
      >"$tmp/window" &
    pid=$!
    deadline=$((SECONDS + 30))
    until window="$(awk -v route="$route" '$1=="canvas-window" && $2~/^[1-9][0-9]*$/ && $3==route { print $2; exit }' "$tmp/window")" &&
          [ -n "$window" ] && "$tmp/inspect" "$pid" "$window"; do
      kill -0 "$pid" 2>/dev/null && [ "$SECONDS" -lt "$deadline" ] || fail "no visible demo window for $id"
      sleep 0.1
    done
    file="$id-$appearance.png"
    screencapture -x -o -l "$window" "$tmp/images/$file" && [ -s "$tmp/images/$file" ] ||
      fail "could not capture $id. Check Screen Recording access."
    stop_demo
    entries="${entries:+$entries,}{\"screen\":\"$id\",\"appearance\":\"$appearance\",\"file\":\"$file\",\"commit\":\"$commit\",\"captured_at\":\"$(now)\"}"
  done
done
[ -n "$entries" ] || fail "no Mac captures requested"
[ "$("$tmp/inspect")" = "$identity" ] || fail "source changed during capture"
cat > "$tmp/images/index.json" <<JSON
{"schema":"toolroll.app-captures/v1","surface":"mac","device":"Mac","os":"$(sw_vers -productVersion)",
"state_key":"$key","commit":"$commit","captured_at":"$(now)","captures":[$entries]}
JSON
plutil -lint "$tmp/images/index.json" >/dev/null
mirror="$repo"
for part in .youi screens toolroll mac; do
  mirror="$mirror/$part"
  [ ! -L "$mirror" ] || fail "refusing a link in the capture mirror"
  mkdir -p "$mirror"
done
for folder in "$cache/$key" "$mirror"; do
  [ ! -L "$folder" ] || fail "refusing a linked capture folder"
  mkdir -p "$folder"
  for source in "$tmp/images/"*.png "$tmp/images/index.json"; do
    dest="$folder/${source##*/}"
    [ ! -L "$dest" ] && [ ! -d "$dest" ] || fail "check $dest"
    staged="$(mktemp "$folder/.incoming.XXXXXXXX")"
    cp "$source" "$staged"
    mv -f "$staged" "$dest"
  done
done
echo "Captured Mac demo at $commit in $cache/$key"
