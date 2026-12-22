#!/bin/bash
# Captures deterministic PNG screenshots of key ToolrollCompanion views on an iOS Simulator
# using only built-in Xcode / xcrun simctl tooling (no third-party UI drivers required).
#
# Usage: ios/scripts/capture-ci-screenshots.sh <path-to-ToolrollCompanion.app> <output-dir>
set -euo pipefail

app_path="${1:?usage: capture-ci-screenshots.sh <ToolrollCompanion.app> <output-dir>}"
out_dir="${2:?usage: capture-ci-screenshots.sh <ToolrollCompanion.app> <output-dir>}"
bundle_id="dev.toolroll.ios"

if [ ! -d "$app_path" ]; then
  echo "error: app bundle not found at $app_path" >&2
  exit 1
fi

mkdir -p "$out_dir"

# Pick the newest available iOS Simulator runtime and a preferred iPhone device type.
sim_info="$(python3 - <<'PY'
import json, subprocess, sys

runtimes_raw = json.loads(subprocess.check_output(["xcrun", "simctl", "list", "runtimes", "-j"], text=True))
ios_runtimes = [r for r in runtimes_raw.get("runtimes", []) if r.get("isAvailable") and r.get("platform") == "iOS"]
if not ios_runtimes:
    sys.exit("error: no available iOS Simulator runtime found")

def ver_key(r):
    return tuple(int(p) if p.isdigit() else 0 for p in str(r.get("version", "0")).split("."))

ios_runtimes.sort(key=ver_key, reverse=True)
runtime = ios_runtimes[0]["identifier"]

devtypes_raw = json.loads(subprocess.check_output(["xcrun", "simctl", "list", "devicetypes", "-j"], text=True))
iphones = [d for d in devtypes_raw.get("devicetypes", []) if d.get("productFamily") == "iPhone" or "iPhone" in d.get("name", "")]
if not iphones:
    sys.exit("error: no iPhone Simulator device type found")

preferred = ["iPhone 17 Pro", "iPhone 16 Pro", "iPhone 16", "iPhone 15 Pro", "iPhone 15"]
chosen = None
for want in preferred:
    for d in iphones:
        if d.get("name") == want:
            chosen = d["identifier"]
            break
    if chosen:
        break
if not chosen:
    chosen = iphones[-1]["identifier"]

print(f"{chosen}\t{runtime}")
PY
)"

device_type="$(printf '%s' "$sim_info" | cut -f1)"
runtime_id="$(printf '%s' "$sim_info" | cut -f2)"
sim_name="toolroll-ci-screens-$$"

echo "Creating Simulator ($sim_name) with device=$device_type runtime=$runtime_id"
udid="$(xcrun simctl create "$sim_name" "$device_type" "$runtime_id")"

wait_helper=""
before_shot=""
cleanup() {
  rm -f "$wait_helper" "$before_shot"
  xcrun simctl terminate "$udid" "$bundle_id" >/dev/null 2>&1 || true # guard: allow best-effort simulator teardown
  xcrun simctl shutdown "$udid" >/dev/null 2>&1 || true # guard: allow best-effort simulator teardown
  xcrun simctl delete "$udid" >/dev/null 2>&1 || true # guard: allow best-effort simulator teardown
}
trap cleanup EXIT

xcrun simctl boot "$udid"
xcrun simctl bootstatus "$udid" -b
xcrun simctl status_bar "$udid" override   --time "9:41"   --batteryState charged   --batteryLevel 100   --wifiBars 3 >/dev/null 2>&1 || true # guard: allow cosmetic status bar override

xcrun simctl install "$udid" "$app_path"

app_running() {
  xcrun simctl spawn "$udid" launchctl list 2>/dev/null | grep -q "$bundle_id"
}

wait_for_app() {
  local want="$1" deadline=$((SECONDS + 20))
  while [ "$SECONDS" -lt "$deadline" ]; do
    if app_running; then
      [ "$want" = running ] && return 0
    else
      [ "$want" = stopped ] && return 0
    fi
    sleep 0.2
  done
  echo "warning: app did not become $want; continuing to screenshot wait" >&2
  return 0
}

# Screen definitions: "<id>|<optional --screen value>"
# Values must match ToolrollCompanion DEBUG `--screen` routes; unknown values silently stay on the inbox.
screens=(
  "work-needs|"
  "work-all|all"
  "task-plan|task:t-auth-refresh"
  "task-review|task:t-frame-limits"
  "terminal-watch|terminal:watch"
  "settings|settings"
)
known_screen_args="||all|settings|terminal:watch|task:t-auth-refresh|task:t-frame-limits|"

wait_helper="$(mktemp)"
before_shot="$(mktemp)"
cat > "$wait_helper" <<'PY'
"""Poll Simulator screenshots until the launched view appears and settles."""
from __future__ import annotations

import struct
import subprocess
import sys
import time
import zlib
from pathlib import Path

PNG_SIG = b"\x89PNG\r\n\x1a\n"


def read_png(path: Path) -> tuple[int, int, bytes]:
    data = path.read_bytes()
    if len(data) < 1024 or not data.startswith(PNG_SIG):
        raise ValueError(f"invalid PNG {path} ({len(data)} bytes)")
    pos = 8
    width = height = None
    bit_depth = color_type = interlace = None
    idat = bytearray()
    while pos + 8 <= len(data):
        length = struct.unpack(">I", data[pos : pos + 4])[0]
        kind = data[pos + 4 : pos + 8]
        chunk = data[pos + 8 : pos + 8 + length]
        pos += 12 + length
        if kind == b"IHDR":
            width, height, bit_depth, color_type, _comp, _filter, interlace = struct.unpack(">IIBBBBB", chunk)
        elif kind == b"IDAT":
            idat.extend(chunk)
        elif kind == b"IEND":
            break
    if width is None or height is None or bit_depth != 8 or interlace != 0 or color_type not in (2, 6):
        raise ValueError(f"unsupported PNG layout in {path}")
    raw = zlib.decompress(bytes(idat))
    bpp = 3 if color_type == 2 else 4
    stride = width * bpp
    expected = (stride + 1) * height
    if len(raw) < expected:
        raise ValueError(f"truncated PNG pixels in {path}")
    out = bytearray(height * stride)
    prev = bytearray(stride)
    src = 0
    for row in range(height):
        filter_type = raw[src]
        src += 1
        scan = bytearray(raw[src : src + stride])
        src += stride
        if filter_type == 1:
            for i in range(stride):
                left = scan[i - bpp] if i >= bpp else 0
                scan[i] = (scan[i] + left) & 255
        elif filter_type == 2:
            for i in range(stride):
                scan[i] = (scan[i] + prev[i]) & 255
        elif filter_type == 3:
            for i in range(stride):
                left = scan[i - bpp] if i >= bpp else 0
                scan[i] = (scan[i] + ((left + prev[i]) // 2)) & 255
        elif filter_type == 4:
            for i in range(stride):
                a = scan[i - bpp] if i >= bpp else 0
                b = prev[i]
                c = prev[i - bpp] if i >= bpp else 0
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                pr = a if pa <= pb and pa <= pc else (b if pb <= pc else c)
                scan[i] = (scan[i] + pr) & 255
        elif filter_type != 0:
            raise ValueError(f"unsupported PNG filter {filter_type} in {path}")
        out[row * stride : (row + 1) * stride] = scan
        prev = scan
    return width, height, bytes(out)


def changed_ratio(a: bytes, b: bytes, bpp: int) -> float:
    if len(a) != len(b) or not a:
        return 1.0
    changed = 0
    pixels = len(a) // bpp
    step = bpp
    for i in range(0, len(a), step):
        if a[i : i + 3] != b[i : i + 3]:
            changed += 1
    return changed / pixels


def capture(udid: str, path: Path) -> None:
    subprocess.check_call(
        ["xcrun", "simctl", "io", udid, "screenshot", "--type=png", str(path)],
        stdout=subprocess.DEVNULL,
    )


def wait_settled(udid: str, out_file: Path, before_file: Path, timeout_s: float) -> None:
    deadline = time.monotonic() + timeout_s
    before = None
    try:
        before = read_png(before_file)
    except Exception:
        before = None
    prev = None
    appeared = False
    frames = 0
    tmp = out_file.with_suffix(".poll.png")
    last_error = "no screenshot yet"
    last_ratio = None
    while time.monotonic() < deadline:
        try:
            capture(udid, tmp)
            width, height, pixels = read_png(tmp)
            bpp = 4 if len(pixels) == width * height * 4 else 3
        except Exception as exc:
            last_error = str(exc)
            continue
        frames += 1
        last_error = f"{frames} frame(s) captured"
        if not appeared:
            if before is None:
                appeared = True
            else:
                bw, bh, bp = before
                last_ratio = changed_ratio(bp, pixels, 4 if len(bp) == bw * bh * 4 else 3)
                if (bw, bh) != (width, height) or last_ratio > 0.04:
                    appeared = True
        if appeared and prev is not None:
            pw, ph, pp = prev
            pbpp = 4 if len(pp) == pw * ph * 4 else 3
            last_ratio = changed_ratio(pp, pixels, bpp if bpp == pbpp else bpp)
            # One matching follow-up frame is enough: each simctl screenshot can take many seconds on CI.
            # Allow a small moving region (terminal caret) while still requiring a settled layout.
            if (pw, ph) == (width, height) and last_ratio <= 0.004:
                tmp.replace(out_file)
                return
        prev = (width, height, pixels)
    tmp.unlink(missing_ok=True)
    raise SystemExit(
        f"error: screenshot did not settle for {out_file.name} within {timeout_s:.0f}s "
        f"({last_error}; appeared={appeared}; last_change={last_ratio})"
    )


def verify_dir(out_dir: Path, screen_ids: list[str]) -> None:
    expected = [f"{screen}-{mode}.png" for mode in ("light", "dark") for screen in screen_ids]
    missing = [name for name in expected if not (out_dir / name).is_file()]
    if missing:
        raise SystemExit(f"error: missing screenshots: {', '.join(missing)}")
    decoded = {}
    for name in expected:
        path = out_dir / name
        decoded[name] = read_png(path)
        if path.stat().st_size < 1024:
            raise SystemExit(f"error: invalid PNG {path} ({path.stat().st_size} bytes)")
    sizes = {(w, h) for w, h, _ in decoded.values()}
    if len(sizes) != 1:
        raise SystemExit(f"error: screenshot sizes differ: {sorted(sizes)}")
    for mode in ("light", "dark"):
        seen = {}
        for screen in screen_ids:
            name = f"{screen}-{mode}.png"
            digest = decoded[name][2]
            for other, other_pixels in seen.items():
                if digest == other_pixels:
                    raise SystemExit(
                        f"error: {name} matches {other}-{mode}.png; a --screen route likely fell back to the same view"
                    )
            seen[screen] = digest
    for screen in screen_ids:
        light = decoded[f"{screen}-light.png"][2]
        dark = decoded[f"{screen}-dark.png"][2]
        if light == dark:
            raise SystemExit(f"error: {screen} light and dark screenshots are identical")
    print(f"Verified {len(expected)} valid iOS PNG screenshots in {out_dir}")


def main() -> None:
    cmd = sys.argv[1]
    if cmd == "wait":
        wait_settled(sys.argv[2], Path(sys.argv[3]), Path(sys.argv[4]), float(sys.argv[5]))
    elif cmd == "verify":
        verify_dir(Path(sys.argv[2]), sys.argv[3].split(","))
    else:
        raise SystemExit(f"error: unknown helper command {cmd}")


if __name__ == "__main__":
    main()
PY

screen_ids=()
for mode in light dark; do
  xcrun simctl ui "$udid" appearance "$mode"
  xcrun simctl terminate "$udid" "$bundle_id" >/dev/null 2>&1 || true # guard: allow app may not be running yet
  wait_for_app stopped
  xcrun simctl io "$udid" screenshot --type=png "$before_shot" >/dev/null
  for entry in "${screens[@]}"; do
    screen_id="${entry%%|*}"
    screen_arg="${entry#*|}"
    case "$known_screen_args" in
      *"|${screen_arg}|"*) ;;
      *)
        echo "error: unknown --screen value '$screen_arg' for $screen_id" >&2
        exit 1
        ;;
    esac
    if [ "$mode" = light ]; then
      screen_ids+=("$screen_id")
    fi
    xcrun simctl terminate "$udid" "$bundle_id" >/dev/null 2>&1 || true # guard: allow app may not be running yet
    wait_for_app stopped
    if [ -n "$screen_arg" ]; then
      xcrun simctl launch "$udid" "$bundle_id" --demo --screen "$screen_arg" >/dev/null
    else
      xcrun simctl launch "$udid" "$bundle_id" --demo >/dev/null
    fi
    wait_for_app running
    out_file="$out_dir/${screen_id}-${mode}.png"
    python3 "$wait_helper" wait "$udid" "$out_file" "$before_shot" 75
    echo "Captured ${screen_id}-${mode}.png"
  done
done

python3 "$wait_helper" verify "$out_dir" "$(IFS=,; echo "${screen_ids[*]}")"
