# macOS `.dmg` Release, Notarization & Homebrew Cask

Toolroll ships a native SwiftUI macOS app (`Toolroll.app`) distributed as a Universal (`arm64` + `x86_64`) signed, notarized `.dmg` on GitHub Releases and via the Homebrew Cask `ap9000/toolroll/toolroll`.

## Install (once signed releases are published)

Once Apple Developer ID signing and notarization secrets are configured on this repository, signed `Toolroll-<version>-macos.dmg` builds publish automatically to [GitHub Releases](https://github.com/ap9000/toolroll/releases/latest) and open a Homebrew Cask PR in `ap9000/homebrew-toolroll`:

```sh
brew install --cask ap9000/toolroll/toolroll
```

Installing the cask also installs the `ap9000/toolroll/toolroll` formula, so launching **Toolroll.app** automatically starts and connects to your local Toolroll engine with zero manual terminal commands. Until signed releases are enabled, build **Toolroll.app** locally from source below.

## Local packaging

```sh
# Fast native-arch app bundle for local development
cd mac && ./build-app.sh

# Compressed read-only .dmg (unsigned/local-dev signed unless TOOLROLL_SIGN_IDENTITY is set)
cd mac && ./build-dmg.sh

# Signed + notarized Universal release .dmg (refuses ad-hoc fallback)
TOOLROLL_SIGN_IDENTITY="Developer ID Application: Your Name (TEAMID)" \
TOOLROLL_NOTARY_PROFILE="toolroll-notary" \
  ./build-dmg.sh --universal --notarize
```

To generate the matching Homebrew Cask file:

```sh
node mac/scripts/render-homebrew-cask.mjs \
  --version 0.9.116 \
  --sha256 <64-hex-sha256> \
  --out Casks/toolroll.rb
```

## Automated GitHub Release workflow

After `publish.yml` creates the GitHub Release for a `v*` tag, its publish job dispatches `.github/workflows/mac-release.yml` at that tag with `tag` set to the release tag, `publish_release: true`, and `allow_unsigned: false`. Only that job has `actions: write` for the dispatch. This explicit dispatch is needed because a release created with `GITHUB_TOKEN` does not trigger `release: published` workflows ([GitHub documentation](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow)).

The `release: published` trigger remains for releases published by hand. You can also run the workflow via **Actions → macOS Release → Run workflow**.

Configure these repository secrets once in GitHub (`Settings → Secrets and variables → Actions`):

| Secret | Required for | How to create |
|---|---|---|
| `APPLE_DEVELOPER_ID_P12` | Signing | Base64-encoded `.p12` export of your `Developer ID Application` certificate (`base64 -i dev-id.p12 \| pbcopy`) |
| `APPLE_DEVELOPER_ID_PASSWORD` | Signing | Password protecting the `.p12` export |
| `APPLE_SIGN_IDENTITY` | Signing | Full certificate common name, e.g. `Developer ID Application: Alex Pelletier (TEAMID)` |
| `APPLE_NOTARY_KEY_BASE64` | Notarization | Base64-encoded App Store Connect API `.p8` key (`AuthKey_<KEYID>.p8`) |
| `APPLE_NOTARY_KEY_ID` | Notarization | 10-character Key ID from App Store Connect |
| `APPLE_NOTARY_ISSUER_ID` | Notarization | Issuer UUID from App Store Connect |
| `HOMEBREW_TAP_TOKEN` | Homebrew Cask PR | Optional fine-grained PAT with `contents: write` + `pull_requests: write` on `ap9000/homebrew-toolroll` |

For both `release: published` and dispatches with `publish_release: true`, the workflow skips building and uploading with a notice if any signing or notarization secret is missing. It never uploads an unsigned `.dmg` to a GitHub Release. Manual `workflow_dispatch` runs default to dry-run (`publish_release: false`, `allow_unsigned: true`) so you can verify packaging and download the workflow artifact before configuring certificates. To publish an existing tag manually, set `tag` to that tag, `publish_release: true`, and `allow_unsigned: false`; all six Apple secrets above are required.
