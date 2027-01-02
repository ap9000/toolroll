# Toolroll for Mac: install, update and release

## Install

Download **Toolroll-&lt;version&gt;-macos.dmg** from [GitHub Releases](https://github.com/ap9000/toolroll/releases/latest) (macOS 14 or later), drag **Toolroll** to **Applications**, and open it. The app bundles the Toolroll server, Rust engine, and Node 24 runtime—no terminal setup or Homebrew install is required.

To also run `toolroll` in your terminal, choose **Toolroll → Install “toolroll” CLI…** (or install via Homebrew Cask: `brew install --cask ap9000/toolroll/toolroll`, which links both `Toolroll.app` and the bundled `toolroll` CLI).

### Switch from the old Homebrew formula

Let active work finish. If you enabled the old login item, run `toolroll background off` first. Quit the app, then run

```sh
toolroll stop
brew uninstall --formula --ignore-dependencies ap9000/toolroll/toolroll
brew install --cask ap9000/toolroll/toolroll
toolroll --version
```

If you already have the cask, use `brew upgrade --cask ap9000/toolroll/toolroll` in place of the install command. Your projects and settings stay in place. Open the app to turn background service back on if needed.

To build from source instead, run `bash mac/build-app.sh`. A copy built from source doesn’t update itself and makes no update request.

## Updates

**Settings → About** shows the version and any update. **Toolroll → Check for Updates…** opens it and checks. Signed copies also check once a day, which you can turn off there.

- Downloading and restarting are separate choices. A downloaded update installs when you choose **Restart to Update** or next quit the app.
- Restarting asks first, because text you haven’t sent or saved may be lost. Keeping that text across a restart is planned.
- The app ships its matching Toolroll server and CLI inside the bundle. If you run an independent external Toolroll service, update it separately as before.
- “Couldn’t check for updates” can also mean the newest GitHub release has no Mac download yet. Try again later.

## Set up once on the owner’s Mac

Signing happens on this Mac, not on GitHub. You need Xcode 26.3 or later, Node 24, Rust with both Mac targets (`cd tui && rustup target add aarch64-apple-darwin x86_64-apple-darwin`) and the GitHub CLI. Keep the values below in your shell or a private file outside the checkout.

1. In your Apple Developer account, create a **Developer ID Application** certificate and install it in Keychain Access. Set `TOOLROLL_SIGN_IDENTITY` to its full name, including the team ID in parentheses.
2. Pick a name for the notarization login, set `TOOLROLL_NOTARY_PROFILE` to it, run `xcrun notarytool store-credentials "$TOOLROLL_NOTARY_PROFILE"` and answer Apple’s prompts.
3. From the checkout, fetch the signing tools and create the update key, once ever. The private half stays in your keychain. Back that keychain up offline: every later version needs the same key.

   ```sh
   swift package --package-path mac --disable-keychain --force-resolved-versions resolve
   mac/.build/artifacts/mac/Sparkle/bin/generate_keys
   ```
4. Set the public half, which is safe to share, and sign in to GitHub:

   ```sh
   export TOOLROLL_SPARKLE_PUBLIC_KEY="$(mac/.build/artifacts/mac/Sparkle/bin/generate_keys -p)"
   gh auth login --hostname github.com
   ```

## Each release

Wait until **Publish** has passed and the GitHub release is public, then run this with the real tag:

```sh
node mac/scripts/release.mjs v1.2.3
```

It names any setting that is missing and stops before building. Otherwise it checks the tag and its Publish run, runs the [signed computer use checks](mac-computer-use.md), builds a universal app from that exact commit, signs it, has Apple notarize it, checks the result, signs the update feed, and uploads the image, checksum, `appcast.xml` and `toolroll.rb`. Run it again after an interruption. It reuses the uploaded image and never replaces one.

Do this for every release: apps look for the feed on the newest one. After the first, open the download on another Mac, then test an update from the version before it.

To test the updater itself without a release or a Developer ID, run `node mac/scripts/update-trial.mjs`. It builds an older and a newer copy under another name and id, serves the update from this Mac, presses the app’s own buttons, and checks that bad updates leave the old copy working. The release scripts refuse those copies.

`toolroll.rb` is the Homebrew cask. Land it as `Casks/toolroll.rb` in the tap before advertising `brew install --cask ap9000/toolroll/toolroll`.

## How an update is trusted

- Only a Developer ID build carrying the public update key gets an updater. The feed address is fixed and uses HTTPS.
- The feed and the image must both carry a valid EdDSA signature. The image is verified before it is opened, and Apple’s signature is checked before the app is replaced.
- The app accepts only a higher version from the matching release address.
- If the private update key is lost, people must install a new download by hand.

## Packaging on GitHub (optional)

The **macOS Release** workflow skips publishing while its Apple secrets are unset, which is the plan here, and says so with a warning on the run. A manual run without secrets builds an unsigned image to try. If you ever sign there instead, set `APPLE_DEVELOPER_ID_P12`, `APPLE_DEVELOPER_ID_PASSWORD`, `APPLE_SIGN_IDENTITY`, `APPLE_NOTARY_KEY_BASE64`, `APPLE_NOTARY_KEY_ID`, `APPLE_NOTARY_ISSUER_ID` and `TOOLROLL_SPARKLE_PUBLIC_KEY`, then still run the command above to sign the feed. `HOMEBREW_TAP_TOKEN` adds the cask pull request.
