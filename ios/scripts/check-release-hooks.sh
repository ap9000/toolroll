#!/bin/bash
# Proves the app's DEBUG-only launch hooks never reach a Release build, two ways:
#  1. source: every `"--flag"` literal in the app's sources (screenshot routes, auto-filing, auto-sending, pairing by
#     argument, frozen states) sits in the first branch of an `#if DEBUG` whose condition is exactly `DEBUG` (not its
#     `#elseif` or `#else`, not `DEBUG || …`, not `!DEBUG`), except the Release features listed below;
#  2. binary: none of them, nor the DEBUG-only sample words, is in the Release binary (`strings`; Swift keeps literals
#     of 15 bytes or less inline in code, which is why the source check comes first).
# The source check first tests itself on the ways around it (a flag in a DEBUG `#else` or `#elseif`, under
# `#if DEBUG || os(iOS)`): each must be caught, or the script fails.
# The software passkey (DebugSoftPasskey, `--soft-passkey…`) is stricter: every mention sits under exactly
# `#if DEBUG && targetEnvironment(simulator)`, so no device build has it, Debug or Release; `--device-debug <app>`
# proves a Debug device binary doesn't contain it.
# Usage: check-release-hooks.sh [<path to the Release ToolrollCompanion.app>]   (no path: the source check only)
#        check-release-hooks.sh --device-debug <path to a Debug iOS-device ToolrollCompanion.app>
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"

# Launch arguments a Release build keeps on purpose.
release_args=("--demo")
markers=("Simulated passkey for UI tests" "setNonceForTest" "Show tax on the checkout total" "Keep the old name as a deprecated alias")

allowed() { for one in "${release_args[@]}"; do [ "$1" = "$one" ] && return 0; done; return 1; }

# Each `"--flag"` literal of a folder's Swift files NOT in an unambiguous DEBUG-only branch, as file:line:flag. One
# frame per open #if: "debug" only for the first branch of `#if DEBUG` exactly; an #elseif or #else branch, and any
# other condition, is "other". A line is DEBUG-only when any open frame is "debug".
unguarded() {
  local folder="$1"
  for file in "$folder"/*.swift; do
    [ -e "$file" ] || continue
    awk -v file="$(basename "$file")" '
      function cond(text) { sub(/^[[:space:]]*#(if|elseif)[[:space:]]+/, "", text); sub(/[[:space:]]*\/\/.*$/, "", text); gsub(/^[[:space:]]+|[[:space:]]+$/, "", text); return text }
      function debugOpen(   i) { for (i = 1; i <= depth; i++) if (frame[i] == "debug") return 1; return 0 }
      /^[[:space:]]*#if[[:space:]]/ { depth++; c = cond($0); frame[depth] = (c == "DEBUG" || c == "DEBUG && targetEnvironment(simulator)") ? "debug" : "other"; next }
      /^[[:space:]]*#elseif[[:space:]]/ { if (depth > 0) frame[depth] = "other"; next }
      /^[[:space:]]*#else([[:space:]]|$)/ { if (depth > 0) frame[depth] = "other"; next }
      /^[[:space:]]*#endif/ { if (depth > 0) depth--; next }
      !debugOpen() {
        line = $0
        while (match(line, /"--[a-z][a-z-]+"/)) {
          print file ":" NR ":" substr(line, RSTART + 1, RLENGTH - 2)
          line = substr(line, RSTART + RLENGTH)
        }
      }' "$file"
  done
}

# 0. Self-test: the source check catches the ways around it, and passes what is guarded.
probe="$(mktemp -d)"
trap 'rm -rf "$probe"' EXIT
cat > "$probe/Else.swift" <<'SWIFT'
#if DEBUG
let ok = "--guarded-flag"
#else
let leaked = "--else-flag"
#endif
SWIFT
cat > "$probe/Or.swift" <<'SWIFT'
#if DEBUG || os(iOS)
let leaked = "--or-flag"
#endif
#if DEBUG // screenshots
#if os(iOS)
let nested = "--nested-flag"
#endif
#elseif os(macOS)
let other = "--elseif-flag"
#endif
SWIFT
caught="$(unguarded "$probe" | sed 's/.*://' | sort | tr '\n' ' ')"
if [ "$caught" != "--else-flag --elseif-flag --or-flag " ]; then
  echo "self-test: the source check got [$caught], expected [--else-flag --elseif-flag --or-flag ]" >&2
  exit 3
fi

# The software passkey's own guard: each line naming it (DebugSoftPasskey, "--soft-passkey…") outside a first branch of
# exactly `#if DEBUG && targetEnvironment(simulator)`, as file:line.
unguarded_soft() {
  local folder="$1"
  for file in "$folder"/*.swift; do
    [ -e "$file" ] || continue
    awk -v file="$(basename "$file")" '
      function cond(text) { sub(/^[[:space:]]*#(if|elseif)[[:space:]]+/, "", text); sub(/[[:space:]]*\/\/.*$/, "", text); gsub(/^[[:space:]]+|[[:space:]]+$/, "", text); return text }
      function simOpen(   i) { for (i = 1; i <= depth; i++) if (frame[i] == "sim") return 1; return 0 }
      /^[[:space:]]*#if[[:space:]]/ { depth++; frame[depth] = (cond($0) == "DEBUG && targetEnvironment(simulator)") ? "sim" : "other"; next }
      /^[[:space:]]*#elseif[[:space:]]/ { if (depth > 0) frame[depth] = "other"; next }
      /^[[:space:]]*#else([[:space:]]|$)/ { if (depth > 0) frame[depth] = "other"; next }
      /^[[:space:]]*#endif/ { if (depth > 0) depth--; next }
      !simOpen() && /DebugSoftPasskey|"--soft-passkey/ { print file ":" NR }' "$file"
  done
}
cat > "$probe/Soft.swift" <<'SWIFT'
#if DEBUG
let a = DebugSoftPasskey.isOn
#endif
#if DEBUG && targetEnvironment(simulator)
let b = DebugSoftPasskey.isOn
#else
let c = "--soft-passkey"
#endif
SWIFT
soft_caught="$(unguarded_soft "$probe" | sed 's/.*://' | tr '\n' ' ')"
if [ "$soft_caught" != "2 7 " ]; then
  echo "self-test: the software-passkey check got [$soft_caught], expected [2 7 ]" >&2
  exit 3
fi
rm -f "$probe/Soft.swift"

# Debug device binary: no software passkey in any Mach-O file of the app.
if [ "${1:-}" = "--device-debug" ]; then
  app="${2:?usage: check-release-hooks.sh --device-debug <Debug iOS-device ToolrollCompanion.app>}"
  test -d "$app" || { echo "no app at $app" >&2; exit 2; }
  found=0
  while IFS= read -r one; do
    file "$one" | grep -q "Mach-O" || continue
    # Read whole (grep -q would end the pipe early, and pipefail would read SIGPIPE as "not found").
    if strings -a "$one" | grep -E 'DebugSoftPasskey|Simulated passkey for UI tests|--soft-passkey' > /dev/null; then echo "software passkey in a device binary: $one" >&2; found=1; fi
  done < <(find "$app" -type f \( -name ToolrollCompanion -o -name '*.dylib' -o -perm -u+x \))
  [ "$found" = 0 ] || exit 1
  echo "device debug: no software passkey in $(basename "$app")"
  exit 0
fi

# 1. Source.
found=0
while IFS= read -r hit; do
  [ -n "$hit" ] || continue
  arg="${hit##*:}"
  allowed "$arg" && continue
  echo "launch argument outside an #if DEBUG branch: $hit" >&2
  found=1
done < <(unguarded "$here/ToolrollCompanion")
[ "$found" = 0 ] || exit 1
args=$(grep -rhoE '"--[a-z][a-z-]+"' "$here/ToolrollCompanion" | tr -d '"' | sort -u)
soft="$(unguarded_soft "$here/ToolrollCompanion")"
if [ -n "$soft" ]; then echo "software passkey outside #if DEBUG && targetEnvironment(simulator): $soft" >&2; exit 1; fi
echo "source: every launch argument but ${release_args[*]} is in an #if DEBUG branch (self-test caught #else, #elseif and DEBUG || …)"
echo "source: the software passkey is only under #if DEBUG && targetEnvironment(simulator)"

# 2. Binary.
[ $# -ge 1 ] || exit 0
binary="$1/ToolrollCompanion"
test -f "$binary" || { echo "no binary at $binary" >&2; exit 2; }
contents="$(strings -a "$binary")"
checked=()
for arg in $args; do
  allowed "$arg" && continue
  checked+=("$arg")
  if grep -qF -- "$arg" <<<"$contents"; then echo "DEBUG-only launch argument in the Release binary: $arg" >&2; found=1; fi
done
for marker in "${markers[@]}"; do
  if grep -qF -- "$marker" <<<"$contents"; then echo "DEBUG-only code in the Release binary: $marker" >&2; found=1; fi
done
[ "$found" = 0 ] || exit 1
echo "binary: none of ${checked[*]} ${markers[*]}"
