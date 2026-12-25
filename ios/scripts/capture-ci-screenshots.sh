#!/bin/bash
# Captures deterministic PNG screenshots of key ToolrollCompanion views on an iOS Simulator
# using only built-in Xcode / xcrun simctl tooling (no third-party UI drivers required).
#
# Usage: ios/scripts/capture-ci-screenshots.sh <path-to-ToolrollCompanion.app> <output-dir> [derived-data]
set -euo pipefail

# --boot prints the new device ID. The caller passes it back as SIMULATOR_ID for capture and teardown.
boot_phone() {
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

  echo >&2 "Creating Simulator ($sim_name) with device=$device_type runtime=$runtime_id"
  udid="$(xcrun simctl create "$sim_name" "$device_type" "$runtime_id")"

  xcrun simctl boot "$udid" >&2
  echo "$udid"
}

if [ "${1:-}" = --boot ]; then
  boot_phone
  exit 0
fi

app_path="${1:?usage: capture-ci-screenshots.sh <ToolrollCompanion.app> <output-dir>}"
out_dir="${2:?usage: capture-ci-screenshots.sh <ToolrollCompanion.app> <output-dir>}"
bundle_id="dev.toolroll.ios"

if [ ! -d "$app_path" ]; then
  echo "error: app bundle not found at $app_path" >&2
  exit 1
fi

mkdir -p "$out_dir"

udid="${SIMULATOR_ID:-$(boot_phone)}"
wait_helper=""
before_shot=""
cleanup() {
  rm -f "$wait_helper" "$before_shot"
  xcrun simctl terminate "$udid" "$bundle_id" >/dev/null 2>&1 || true # guard: allow best-effort simulator teardown
  xcrun simctl shutdown "$udid" >/dev/null 2>&1 || true # guard: allow best-effort simulator teardown
  xcrun simctl delete "$udid" >/dev/null 2>&1 || true # guard: allow best-effort simulator teardown
}
trap cleanup EXIT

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
import tempfile
import time
from operator import ne
from pathlib import Path

PNG_SIG = b"\x89PNG\r\n\x1a\n"
# How long a drawn screen must hold still. Screens arrive in steps, so two quick matching frames aren't enough.
STILL_S = 2.0


def read_bmp(path: Path) -> tuple[int, int, bytes]:
    """Read an uncompressed 32-bit BMP. Decoding PNGs in Python took up to a minute a frame on CI."""
    data = path.read_bytes()
    if len(data) < 1024 or data[:2] != b"BM":
        raise ValueError(f"invalid BMP {path} ({len(data)} bytes)")
    offset = struct.unpack_from("<I", data, 10)[0]
    width, height, _planes, depth, compression = struct.unpack_from("<iiHHI", data, 18)
    size = width * abs(height) * 4
    if width <= 0 or height == 0 or depth != 32 or compression not in (0, 3):
        raise ValueError(f"unsupported BMP layout in {path}")
    if len(data) < offset + size:
        raise ValueError(f"truncated BMP pixels in {path}")
    return width, abs(height), data[offset : offset + size]


def convert(kind: str, source: Path, target: Path) -> None:
    subprocess.check_call(["sips", "-s", "format", kind, str(source), "--out", str(target)], stdout=subprocess.DEVNULL)


def changed_ratio(a: bytes, b: bytes) -> float:
    """The share of pixels that differ, whole pixels compared at a time."""
    if len(a) != len(b) or not a:
        return 1.0
    if a == b:
        return 0.0
    return sum(map(ne, memoryview(a).cast("I"), memoryview(b).cast("I"))) / (len(a) // 4)


def is_blank(width: int, height: int, pixels: bytes) -> bool:
    """The launch screen: one color between the status bar and the home indicator."""
    middle = pixels[width * 4 * (height // 10) : width * 4 * (height * 19 // 20)]
    return middle == middle[:4] * (len(middle) // 4)


def capture(udid: str, path: Path) -> None:
    subprocess.check_call(
        ["xcrun", "simctl", "io", udid, "screenshot", "--type=bmp", str(path)],
        stdout=subprocess.DEVNULL,
    )


def wait_settled(udid: str, out_file: Path, before_file: Path, timeout_s: float) -> None:
    deadline = time.monotonic() + timeout_s
    before = None
    try:
        before = read_bmp(before_file)
    except Exception:
        before = None
    prev = None
    appeared = False
    frames = 0
    tmp = out_file.with_suffix(".poll.bmp")
    last_error = "no screenshot yet"
    last_ratio = None
    while time.monotonic() < deadline:
        try:
            capture(udid, tmp)
            width, height, pixels = read_bmp(tmp)
        except Exception as exc:
            last_error = str(exc)
            continue
        taken = time.monotonic()
        frames += 1
        last_error = f"{frames} frame(s) captured"
        if is_blank(width, height, pixels):
            last_error = f"{frames} frame(s) captured, the last one blank"
            prev = None
            continue
        if not appeared:
            if before is None:
                appeared = True
            else:
                bw, bh, bp = before
                last_ratio = changed_ratio(bp, pixels)
                if (bw, bh) != (width, height) or last_ratio > 0.04:
                    appeared = True
        if appeared and prev is not None:
            pw, ph, pp, since = prev
            last_ratio = changed_ratio(pp, pixels)
            # Allow a small moving region (terminal caret) while still requiring a settled layout.
            if (pw, ph) == (width, height) and last_ratio <= 0.004:
                if taken - since >= STILL_S:
                    convert("png", tmp, out_file)
                    tmp.unlink()
                    return
                continue
        prev = (width, height, pixels, taken)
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
    with tempfile.TemporaryDirectory() as scratch:
        for name in expected:
            path = out_dir / name
            if path.stat().st_size < 1024 or not path.read_bytes().startswith(PNG_SIG):
                raise SystemExit(f"error: invalid PNG {path} ({path.stat().st_size} bytes)")
            raw = Path(scratch) / f"{name}.bmp"
            convert("bmp", path, raw)
            decoded[name] = read_bmp(raw)
            if is_blank(*decoded[name]):
                raise SystemExit(f"error: {name} is blank")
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
  xcrun simctl io "$udid" screenshot --type=bmp "$before_shot" >/dev/null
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

# CI reuses the booted phone for the interactive demo. JourneyCase writes PNGs beside the static shots.
if [ -n "${3:-}" ]; then
  plans=("$3"/Build/Products/ToolrollCompanion*.xctestrun)
  test "${#plans[@]}" -eq 1 && test -f "${plans[0]}" || { echo "Expected one built UI test plan" >&2; exit 1; }
  TEST_RUNNER_E2E_OUT="$out_dir" xcodebuild test-without-building \
    -xctestrun "${plans[0]}" -destination "platform=iOS Simulator,id=$udid" \
    -parallel-testing-enabled NO -only-testing:ToolrollCompanionUITests/TurboModeJourneyUITests \
    -only-testing:ToolrollCompanionUITests/LeadTranscriptJourneyUITests/testBuildersAndProjects
  for mode in light dark; do
    test -s "$out_dir/lead-builders-$mode.png"
    for screen in status card details activity paused long hidden; do
      test -s "$out_dir/turbo-$mode-$screen.png"
    done
  done
fi
