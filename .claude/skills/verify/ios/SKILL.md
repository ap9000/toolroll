---
name: ios
description: Verify Toolroll Companion changes in iOS Simulator with seeded Mac journeys or light and dark demo screenshots.
---

# Verify the iPhone or iPad app

Use the [evidence setup](../SKILL.md) on a Mac with Xcode and an iOS runtime.
For behavior, run one [journey set](../../../../ios/scripts/run-ui-journeys.sh)
at a time. Runs share ports. Smoke removes the app and resets the Simulator
keychain, so create a disposable iPhone and delete only that one.

```sh
(
  udid=$(bash ios/scripts/capture-ci-screenshots.sh --boot) || exit 1
  trap 'xcrun simctl delete "$udid"' EXIT
  bash ios/scripts/run-ui-journeys.sh "$udid" --smoke --out "$out/journeys"
)
```

For result drafts replace `--smoke` with
`ToolrollCompanionUITests/CompanionJourneyUITests/test17ResultEvidenceAndDraftSurvivesRestart`.
For iPad use a disposable iPad and `ToolrollCompanionUITests/IPadJourneyUITests`.
Keep `--out` absolute because the runner changes directories. Require exit 0,
the expected passes and zero failures. Inspect `$out/journeys/shard*/shots/`,
`xcodebuild.log` and `journeys.xcresult`.

For [CI screenshots](../../../../.github/workflows/ios-nightly.yml), let the
[capture script](../../../../ios/scripts/capture-ci-screenshots.sh) create its
own phone. It deletes even a supplied Simulator on exit.

```sh
dd="$out/derived"
bash ios/scripts/build-ci.sh debug "$dd" &&
  env -u SIMULATOR_ID bash ios/scripts/capture-ci-screenshots.sh \
    "$dd/Build/Products/Debug-iphonesimulator/ToolrollCompanion.app" "$out/ios" "$dd"
```

Look for 12 verified PNGs, then passing interactive tests and exit 0.
Inspect both appearances for the correct screen. Demo captures alone
cannot prove pairing or approval works.

For the [AXe gallery](../../../../scripts/screens/ios.mjs) instead, run
`npm run screens -- --only ios --out "$out/gallery"`. Check `$out/gallery/index.html`
for missed taps. Avoid concurrent runs on the shared `toolroll-screens` Simulator.
