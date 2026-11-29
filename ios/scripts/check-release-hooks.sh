#!/bin/bash
# Proves the app's DEBUG-only launch hooks never reach a Release build, two ways:
#  1. source: every `"--flag"` literal in the app's sources (screenshot routes, auto-filing, auto-sending, pairing by
#     argument, frozen states) sits inside an `#if DEBUG` block, except the Release features listed below;
#  2. binary: none of them, nor the DEBUG-only sample words, is in the Release binary (`strings`; Swift keeps literals
#     of 15 bytes or less inline in code, which is why the source check comes first).
# Usage: check-release-hooks.sh [<path to the Release ToolrollCompanion.app>]   (no path: the source check only)
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"

# Launch arguments a Release build keeps on purpose.
release_args=("--demo")
markers=("setNonceForTest" "Show tax on the checkout total" "Keep the old name as a deprecated alias")

allowed() { for one in "${release_args[@]}"; do [ "$1" = "$one" ] && return 0; done; return 1; }

# 1. Source.
found=0
while IFS= read -r hit; do
  arg="${hit##*:}"
  allowed "$arg" && continue
  echo "launch argument outside #if DEBUG: $hit" >&2
  found=1
done < <(for file in "$here"/ToolrollCompanion/*.swift; do
  awk -v file="$(basename "$file")" '
    /^[[:space:]]*#if DEBUG/ { depth++; next }
    /^[[:space:]]*#if / { if (depth > 0) depth++; next }
    /^[[:space:]]*#endif/ { if (depth > 0) depth--; next }
    depth == 0 {
      line = $0
      while (match(line, /"--[a-z][a-z-]+"/)) {
        print file ":" NR ":" substr(line, RSTART + 1, RLENGTH - 2)
        line = substr(line, RSTART + RLENGTH)
      }
    }' "$file"
done)
[ "$found" = 0 ] || exit 1
args=$(grep -rhoE '"--[a-z][a-z-]+"' "$here/ToolrollCompanion" | tr -d '"' | sort -u)
echo "source: every launch argument but ${release_args[*]} is inside #if DEBUG"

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
