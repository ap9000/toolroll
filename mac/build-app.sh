#!/usr/bin/env bash
set +x
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$SCRIPT_DIR"

UNIVERSAL=0
TARGET_ARCH=""
REQUIRE_SIGNING=0
PREPARE_VERIFICATION=0
BUNDLE_DAEMON=1
PAIRING_PROFILE=""
APP_VERSION="${TOOLROLL_APP_VERSION:-}"
BUILD_NUMBER="${TOOLROLL_BUILD_NUMBER:-}"
APP_OUT="$SCRIPT_DIR/build/Toolroll.app"
TRIAL_FOLDER=""
TRIAL_RELEASES=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --prepare-computer-use-verification)
      PREPARE_VERIFICATION=1
      shift
      ;;
    --update-trial)
      TRIAL_FOLDER="${2:?Specify the trial folder}"
      TRIAL_RELEASES="${3:?Specify the local release address}"
      shift 3
      ;;
    --universal)
      UNIVERSAL=1
      shift
      ;;
    --arch)
      TARGET_ARCH="${2:-}"
      shift 2
      ;;
    --provisioning-profile)
      PAIRING_PROFILE="${2:?Specify the Developer ID provisioning profile for com.toolroll.mac}"
      REQUIRE_SIGNING=1
      shift 2
      ;;
    --require-signing|--release)
      REQUIRE_SIGNING=1
      shift
      ;;
    --version)
      APP_VERSION="${2:-}"
      shift 2
      ;;
    --build-number)
      BUILD_NUMBER="${2:-}"
      shift 2
      ;;
    --no-bundle-daemon)
      BUNDLE_DAEMON=0
      shift
      ;;
    --output)
      APP_OUT="${2:-}"
      shift 2
      ;;
    *)
      echo "error: unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

if [[ -z "$APP_VERSION" && -f "$REPO_ROOT/package.json" ]] && command -v node >/dev/null 2>&1; then
  APP_VERSION="$(node -p "require('$REPO_ROOT/package.json').version" 2>/dev/null || echo "")"
fi
if [[ -z "$APP_VERSION" ]]; then
  APP_VERSION="1.0.0"
fi
if [[ -z "$BUILD_NUMBER" ]]; then
  BUILD_NUMBER="$APP_VERSION"
fi

if command -v node >/dev/null 2>&1 && [[ -f "$REPO_ROOT/scripts/lint-comments.mjs" ]]; then
  echo "==> Checking comment lint rule..."
  (cd "$REPO_ROOT" && node scripts/lint-comments.mjs mac/Sources mac/Tests)
fi

echo "==> Checking the Canvas capture script built into the app..."
"$SCRIPT_DIR/scripts/embed-canvas-capture.sh" --check

if [[ -n "${TOOLROLL_GHOSTTY_VENDOR:-}" ]]; then
  "$SCRIPT_DIR/scripts/seed-ghostty.sh" "$TOOLROLL_GHOSTTY_VENDOR"
elif [[ "${TOOLROLL_GHOSTTY_FETCH:-}" == "1" ]]; then
  "$SCRIPT_DIR/scripts/seed-ghostty.sh" --fetch
fi

# Every package is public. Looking for a saved GitHub login can hang on a hidden keychain prompt.
SWIFT_BUILD_ARGS=(-c release --product ToolrollApp --force-resolved-versions --disable-keychain -Xlinker -rpath -Xlinker @executable_path/../Frameworks)
if [[ "$PREPARE_VERIFICATION" -eq 1 ]]; then
  if [[ "$REQUIRE_SIGNING" -eq 1 || -n "$PAIRING_PROFILE" ]]; then
    echo "The verification build is signed separately. See mac/scripts/verify-computer-use.sh." >&2
    exit 2
  fi
  APP_OUT="$SCRIPT_DIR/build/verification/Toolroll.app"
  SWIFT_BUILD_ARGS+=(--scratch-path "$SCRIPT_DIR/.build/verification" -Xswiftc -DCU_SIGNED_VERIFICATION)
fi

# Only mac/scripts/update-trial.mjs asks for this: a copy that updates from this Mac, under another name and id.
if [[ -n "$TRIAL_FOLDER" ]]; then
  if [[ "$REQUIRE_SIGNING" -eq 1 || "$PREPARE_VERIFICATION" -eq 1 || ! "$TRIAL_RELEASES" =~ ^http://localhost:[0-9]+/releases$ ]]; then
    echo "error: an update trial is never a release and only updates from this Mac." >&2
    exit 2
  fi
  SWIFT_BUILD_ARGS+=(--scratch-path "$SCRIPT_DIR/.build/trial" -Xswiftc -DUPDATE_TRIAL)
fi

ARM64_BIN=""
X86_64_BIN=""
X86_64_BIN_DIR=""
if [[ "$UNIVERSAL" -eq 1 ]]; then
  echo "==> Building ToolrollApp (release, arm64)..."
  swift build "${SWIFT_BUILD_ARGS[@]}" --arch arm64
  echo "==> Building ToolrollApp (release, x86_64)..."
  swift build "${SWIFT_BUILD_ARGS[@]}" --arch x86_64
  BIN_DIR="$(swift build "${SWIFT_BUILD_ARGS[@]}" --arch arm64 --show-bin-path)"
  X86_64_BIN_DIR="$(swift build "${SWIFT_BUILD_ARGS[@]}" --arch x86_64 --show-bin-path)"
  ARM64_BIN="$BIN_DIR/ToolrollApp"
  X86_64_BIN="$X86_64_BIN_DIR/ToolrollApp"
  if [[ ! -x "$ARM64_BIN" ]]; then
    echo "error: built arm64 binary not found at $ARM64_BIN" >&2
    exit 1
  fi
  if [[ ! -x "$X86_64_BIN" ]]; then
    echo "error: built x86_64 binary not found at $X86_64_BIN" >&2
    exit 1
  fi
else
  if [[ -n "$TARGET_ARCH" ]]; then
    echo "==> Building ToolrollApp (release, $TARGET_ARCH)..."
    SWIFT_BUILD_ARGS+=(--arch "$TARGET_ARCH")
  else
    echo "==> Building ToolrollApp (release)..."
  fi
  swift build "${SWIFT_BUILD_ARGS[@]}"
  BIN_DIR="$(swift build "${SWIFT_BUILD_ARGS[@]}" --show-bin-path)"
  BIN_PATH="$BIN_DIR/ToolrollApp"
  if [[ ! -x "$BIN_PATH" ]]; then
    echo "error: built binary not found at $BIN_PATH" >&2
    exit 1
  fi
fi

APP_DIR="$APP_OUT"
CONTENTS_DIR="$APP_DIR/Contents"
MACOS_DIR="$CONTENTS_DIR/MacOS"
RESOURCES_DIR="$CONTENTS_DIR/Resources"

rm -rf "$APP_DIR"
mkdir -p "$MACOS_DIR" "$RESOURCES_DIR"
cp "$REPO_ROOT/THIRD_PARTY_NOTICES.md" "$RESOURCES_DIR/"

if [[ "$UNIVERSAL" -eq 1 ]]; then
  echo "==> Combining arm64 and x86_64 binaries with lipo..."
  lipo -create "$ARM64_BIN" "$X86_64_BIN" -output "$MACOS_DIR/ToolrollApp"
else
  cp "$BIN_PATH" "$MACOS_DIR/ToolrollApp"
fi
chmod +x "$MACOS_DIR/ToolrollApp"

SPARKLE="$CONTENTS_DIR/Frameworks/Sparkle.framework"
mkdir -p "$CONTENTS_DIR/Frameworks"
ditto "$BIN_DIR/Sparkle.framework" "$SPARKLE"
if [[ "$UNIVERSAL" -eq 1 ]]; then
  lipo "$SPARKLE/Sparkle" -verify_arch arm64 x86_64
fi

if [[ "$UNIVERSAL" -eq 1 ]]; then
  if ! lipo "$MACOS_DIR/ToolrollApp" -verify_arch arm64 x86_64; then
    echo "error: universal executable verification failed for $MACOS_DIR/ToolrollApp" >&2
    exit 1
  fi
fi

shopt -s nullglob
ghostty_bundles=("$BIN_DIR"/*_GhosttyTerminal.bundle)
if [[ "$UNIVERSAL" -eq 1 ]]; then
  x86_64_ghostty_bundles=("$X86_64_BIN_DIR"/*_GhosttyTerminal.bundle)
  if [[ ${#x86_64_ghostty_bundles[@]} -ne 1 || ! -d "${x86_64_ghostty_bundles[0]}" ]]; then
    echo "error: expected one GhosttyTerminal resource bundle in $X86_64_BIN_DIR" >&2
    exit 1
  fi
fi
shopt -u nullglob
if [[ ${#ghostty_bundles[@]} -ne 1 || ! -d "${ghostty_bundles[0]}" ]]; then
  echo "error: expected one GhosttyTerminal resource bundle in $BIN_DIR" >&2
  exit 1
fi
GHOSTTY_BUNDLE_NAME="$(basename "${ghostty_bundles[0]}")"
ditto "${ghostty_bundles[0]}" "$RESOURCES_DIR/$GHOSTTY_BUNDLE_NAME"

GHOSTTY_BUNDLE_DIR="$RESOURCES_DIR/$GHOSTTY_BUNDLE_NAME"
HAS_GHOSTTY_RESOURCES=0
if [[ -f "$GHOSTTY_BUNDLE_DIR/Info.plist" && -f "$GHOSTTY_BUNDLE_DIR/terminfo/67/ghostty" ]]; then
  HAS_GHOSTTY_RESOURCES=1
elif [[ -f "$GHOSTTY_BUNDLE_DIR/Contents/Info.plist" && -f "$GHOSTTY_BUNDLE_DIR/Contents/Resources/terminfo/67/ghostty" ]]; then
  HAS_GHOSTTY_RESOURCES=1
fi
if [[ ! -f "$RESOURCES_DIR/THIRD_PARTY_NOTICES.md" || "$HAS_GHOSTTY_RESOURCES" -ne 1 ]]; then
  echo "error: packaged resources verification failed in $RESOURCES_DIR" >&2
  exit 1
fi

if [[ "$PREPARE_VERIFICATION" -eq 1 || -n "$TRIAL_FOLDER" ]]; then
  BUNDLE_DAEMON=0
fi
if [[ "$REQUIRE_SIGNING" -eq 1 && "$BUNDLE_DAEMON" -eq 0 ]]; then
  echo "error: signed releases must bundle the local Toolroll daemon (remove --no-bundle-daemon)." >&2
  exit 2
fi

if [[ "$BUNDLE_DAEMON" -eq 1 ]]; then
  if command -v node >/dev/null 2>&1 && [[ -f "$SCRIPT_DIR/scripts/bundle-daemon.mjs" ]]; then
    echo "==> Bundling Toolroll server, Rust engine, and Node 24 runtime..."
    BUNDLE_ARGS=(--resources "$RESOURCES_DIR" --version "$APP_VERSION")
    if [[ "$UNIVERSAL" -eq 1 ]]; then
      BUNDLE_ARGS+=(--universal)
    elif [[ -n "$TARGET_ARCH" ]]; then
      BUNDLE_ARGS+=(--arch "$TARGET_ARCH")
    fi
    if [[ "$REQUIRE_SIGNING" -eq 1 ]]; then
      BUNDLE_ARGS+=(--require-pinned-node)
    fi
    if [[ -n "${TOOLROLL_RELEASE_COMMIT:-}" ]]; then
      BUNDLE_ARGS+=(--commit "$TOOLROLL_RELEASE_COMMIT")
    fi
    node "$SCRIPT_DIR/scripts/bundle-daemon.mjs" "${BUNDLE_ARGS[@]}"
  elif [[ "$REQUIRE_SIGNING" -eq 1 ]]; then
    echo "error: node is required to bundle the local Toolroll daemon into a signed release." >&2
    exit 1
  fi
fi

ICON_SRC="$SCRIPT_DIR/Assets/AppIcon.icns"
if [[ -f "$ICON_SRC" ]]; then
  cp "$ICON_SRC" "$RESOURCES_DIR/AppIcon.icns"
fi

cat > "$CONTENTS_DIR/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleDisplayName</key>
  <string>Toolroll</string>
  <key>CFBundleExecutable</key>
  <string>ToolrollApp</string>
  <key>CFBundleIdentifier</key>
  <string>com.toolroll.mac</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>Toolroll</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${APP_VERSION}</string>
  <key>CFBundleVersion</key>
  <string>${BUILD_NUMBER}</string>
  <key>LSApplicationCategoryType</key>
  <string>public.app-category.developer-tools</string>
  <key>LSMinimumSystemVersion</key>
  <string>14.0</string>
  <key>NSDocumentsFolderUsageDescription</key>
  <string>Toolroll accesses your local project repositories to discover routes, open Markdown artifacts, and run local Canvas previews.</string>
  <key>NSLocalNetworkUsageDescription</key>
  <string>Toolroll uses your local network to pair your iPhone with this Mac.</string>
  <key>NSMicrophoneUsageDescription</key>
  <string>Toolroll uses the microphone for on-device voice dictation into the Lead composer.</string>
  <key>NSSpeechRecognitionUsageDescription</key>
  <string>Toolroll uses Apple Speech on-device to transcribe your voice into the Lead composer.</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSPrincipalClass</key>
  <string>NSApplication</string>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
</dict>
</plist>
PLIST

private_tool() {
  "$@" >/dev/null 2>&1 || { echo "error: ${1##*/} failed during packaging." >&2; return 1; }
}

# Sparkle's downloader keeps its own entitlements, so nested code is signed first and never with --deep.
sign_with_developer_id() {
  local inner="$SPARKLE/Versions/Current" nested daemon_bin
  if [[ -d "$RESOURCES_DIR/daemon" ]]; then
    local binaries
    binaries="$(mktemp)"
    node "$SCRIPT_DIR/scripts/bundle-daemon.mjs" --list-mach-o "$RESOURCES_DIR/daemon" > "$binaries"
    while IFS= read -r -d '' daemon_bin; do
      [[ "$daemon_bin" != "$RESOURCES_DIR/daemon/node" ]] || continue
      private_tool codesign --force --options runtime --timestamp --sign "$SIGN_ID" "$daemon_bin"
    done < "$binaries"
    rm -f "$binaries"
    [[ -f "$RESOURCES_DIR/daemon/node" && ! -L "$RESOURCES_DIR/daemon/node" ]]
    private_tool codesign --force --options runtime --timestamp --entitlements "$SCRIPT_DIR/entitlements-node.plist" --sign "$SIGN_ID" "$RESOURCES_DIR/daemon/node"
    node "$SCRIPT_DIR/scripts/bundle-daemon.mjs" --verify "${BUNDLE_ARGS[@]}"
  fi
  private_tool codesign --force --options runtime --timestamp --preserve-metadata=entitlements --sign "$SIGN_ID" "$inner/XPCServices/Downloader.xpc"
  for nested in "$inner/XPCServices/Installer.xpc" "$inner/Autoupdate" "$inner/Updater.app" "$SPARKLE"; do
    private_tool codesign --force --options runtime --timestamp --sign "$SIGN_ID" "$nested"
  done
  private_tool codesign --force --options runtime --timestamp --entitlements "$1" --sign "$SIGN_ID" "$APP_DIR"
}

plist="$CONTENTS_DIR/Info.plist"
RELEASES="https://github.com/ap9000/toolroll/releases"
if [[ -n "$TRIAL_FOLDER" ]]; then
  RELEASES="$TRIAL_RELEASES"
  plutil -replace CFBundleIdentifier -string com.toolroll.mac.trial "$plist"
  plutil -replace CFBundleName -string "Toolroll Update Trial" "$plist"
  plutil -replace CFBundleDisplayName -string "Toolroll Update Trial" "$plist"
  plutil -insert ToolrollUpdateTrial -string "$RELEASES" "$plist"
  plutil -insert ToolrollUpdateTrialFolder -string "$TRIAL_FOLDER" "$plist"
elif [[ "$REQUIRE_SIGNING" -eq 1 ]] && grep -q ToolrollUpdateTrial "$MACOS_DIR/ToolrollApp"; then
  echo "error: this app was built for an update trial; refusing to release it." >&2
  exit 1
fi

if [[ "$REQUIRE_SIGNING" -eq 1 || -n "$TRIAL_FOLDER" ]]; then
  plutil -insert ToolrollRelease -bool YES "$plist"
  if [[ -n "${TOOLROLL_SPARKLE_PUBLIC_KEY:-}" ]]; then
    [[ "$TOOLROLL_SPARKLE_PUBLIC_KEY" =~ ^[A-Za-z0-9+/]{43}=$ ]] || { echo "Invalid Sparkle public key" >&2; exit 1; }
    [[ "$BUILD_NUMBER" == "$APP_VERSION" && "$APP_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "Updates require matching release versions" >&2; exit 1; }
    plutil -insert SUPublicEDKey -string "$TOOLROLL_SPARKLE_PUBLIC_KEY" "$plist"
    plutil -insert SUFeedURL -string "$RELEASES/latest/download/appcast.xml" "$plist"
    plutil -insert SUScheduledCheckInterval -integer 86400 "$plist"
    for on in SURequireSignedFeed SUVerifyUpdateBeforeExtraction SUEnableAutomaticChecks; do
      plutil -insert "$on" -bool YES "$plist"
    done
    for off in SUAllowsKeyRotationBeforeExtraction SUAllowsAutomaticUpdates SUAutomaticallyUpdate SUEnableSystemProfiling; do
      plutil -insert "$off" -bool NO "$plist"
    done
  fi
  if [[ -n "${TOOLROLL_RELEASE_COMMIT:-}" ]]; then
    plutil -insert ToolrollReleaseCommit -string "$TOOLROLL_RELEASE_COMMIT" "$plist"
  fi
fi

# Extended attributes (Finder info, provenance) make codesign refuse with "detritus not allowed": strip them first.
find "$APP_DIR" ! -type l -exec xattr -d com.apple.FinderInfo {} + 2>/dev/null || true # guard: allow — FileProvider FinderInfo cleanup before codesign
xattr -cr "$APP_DIR" 2>/dev/null || true # guard: allow — a missing xattr tool only skips the cleanup

if [[ "$PREPARE_VERIFICATION" -eq 1 ]]; then
  echo "Verification fixture assembled. Signing and identity checks still required."
  exit 0
fi

if command -v codesign >/dev/null 2>&1; then
  SIGN_ID="${TOOLROLL_SIGN_IDENTITY:-}"
  if [[ -z "$SIGN_ID" ]] && command -v security >/dev/null 2>&1; then
    IDENTITIES="$(security find-identity -v -p codesigning 2>/dev/null)" || IDENTITIES=""
    if [[ "$REQUIRE_SIGNING" -eq 1 ]]; then
      if echo "$IDENTITIES" | grep -q '"Developer ID Application:'; then
        SIGN_ID="$(echo "$IDENTITIES" | sed -n 's/.*"\(Developer ID Application:[^"]*\)".*/\1/p' | head -n 1)"
      fi
    else
      if echo "$IDENTITIES" | grep -q '"Toolroll Local Dev"'; then
        SIGN_ID="Toolroll Local Dev"
      elif echo "$IDENTITIES" | grep -q '"Apple Development:'; then
        SIGN_ID="$(echo "$IDENTITIES" | sed -n 's/.*"\(Apple Development:[^"]*\)".*/\1/p' | head -n 1)"
      elif echo "$IDENTITIES" | grep -q '"Developer ID Application:'; then
        SIGN_ID="$(echo "$IDENTITIES" | sed -n 's/.*"\(Developer ID Application:[^"]*\)".*/\1/p' | head -n 1)"
      fi
    fi
  fi

  if [[ "$REQUIRE_SIGNING" -eq 1 ]]; then
    if [[ -z "$SIGN_ID" || "$SIGN_ID" == "-" ]]; then
      echo "error: --require-signing needs a Developer ID Application identity (set TOOLROLL_SIGN_IDENTITY); refusing ad-hoc fallback." >&2
      exit 1
    fi
    ENTITLEMENTS="$SCRIPT_DIR/entitlements.plist"
    if [[ -n "$PAIRING_PROFILE" ]]; then
      [[ -f "$PAIRING_PROFILE" && ! -L "$PAIRING_PROFILE" ]] || { echo "Invalid provisioning profile" >&2; exit 1; }
      cp "$PAIRING_PROFILE" "$CONTENTS_DIR/embedded.provisionprofile"
      ENTITLEMENTS="$(mktemp)"
      trap 'rm -f "$ENTITLEMENTS"' EXIT
      cp "$SCRIPT_DIR/entitlements.plist" "$ENTITLEMENTS"
      private_tool /usr/libexec/PlistBuddy -c "Add :com.apple.application-identifier string R2LSGQ532L.com.toolroll.mac" \
        -c "Add :com.apple.developer.team-identifier string R2LSGQ532L" \
        -c "Add :keychain-access-groups array" \
        -c "Add :keychain-access-groups:0 string R2LSGQ532L.com.toolroll.mac" "$ENTITLEMENTS"
    fi
    echo "==> Signing release bundle with hardened runtime..."
    sign_with_developer_id "$ENTITLEMENTS"
    private_tool codesign --verify --deep --strict --verbose=2 "$APP_DIR"
  elif [[ -n "$SIGN_ID" && "$SIGN_ID" != "-" ]]; then
    if [[ "$SIGN_ID" == Developer\ ID\ Application:* ]]; then
      echo "==> Signing with hardened runtime..."
      sign_with_developer_id "$SCRIPT_DIR/entitlements.plist"
    else
      echo "==> Signing app..."
      private_tool codesign --force --deep --sign "$SIGN_ID" "$APP_DIR"
    fi
    private_tool codesign --verify --deep --strict "$APP_DIR"
  else
    private_tool codesign --force --deep --sign - "$APP_DIR" >/dev/null || { echo "codesign failed once; retrying after clearing attributes" >&2; xattr -cr "$APP_DIR" 2>/dev/null || true; private_tool codesign --force --deep --sign - "$APP_DIR" >/dev/null; } # guard: allow — xattr cleanup is best effort before the retry
  fi
elif [[ "$REQUIRE_SIGNING" -eq 1 ]]; then
  echo "error: codesign is required when --require-signing is set." >&2
  exit 1
fi

echo "==> Packaged native macOS bundle: $APP_DIR (v${APP_VERSION})"
echo "    Launch with: open \"$APP_DIR\""
