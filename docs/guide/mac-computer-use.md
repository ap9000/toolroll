# Verify computer use on a Mac

The signed checks run on the Mac that signs the release. `node mac/scripts/release.mjs` runs them before it builds the image, and stops there if one fails. To run them on their own, set `TOOLROLL_SIGN_IDENTITY` to your Developer ID Application certificate and run:

```sh
bash mac/scripts/verify-computer-use.sh release
```

This builds a universal app with a verification-only entry point, signs it, compares its team with the console’s pinned team, and builds the native relay. It publishes no app or other artifact. A missing identity, a team mismatch or a skipped automated case fails it.

GitHub holds no signing secrets, so each pull request that touches the bridge runs **Mac bridge** instead: it builds the universal app, checks that a copy without a Developer ID signature is refused, and runs the relay and bridge tests that need no signature. It never stands in for the signed checks. **Actions → Mac computer use → Run workflow** runs the signed checks on GitHub, and fails unless you add the Developer ID secrets there.

Only the signed checks set `TOOLROLL_SIGNED_MAC_TESTS=1`. The app uses an ephemeral key and a disposable console database. The normal app has no verification entry point. No test requires an enrolled Keychain key or screen access.

| Check | Evidence |
| --- | --- |
| CU1 | The relay accepts the signed process and rejects its ad-hoc copy as unsigned before reading the stream. Both can read the fixture’s instance secret. The peer unit tests cover replay of a stolen hello. |
| CU7 | Both bundles have valid signatures and the same bundle identifier. Only the original satisfies the app’s Developer ID requirement. The replacement is re-signed ad hoc. During a synthetic View read, the verifier substitutes the live replacement PID. The production guest check must reject it and discard the read. |
| CU8 | A synthetic focus notification changes the subrole to the AppKit secure text field subrole during a capture. The signed app must pause and discard it. |
| CU13 | Each permission probe turns false in turn. The signed app must revoke access and drop the capture. The manual check below covers real macOS permission changes. |
| CU14 | A synthetic mouse movement enters the listen-only callback’s classifier during capture. The signed app must pause and discard the result. |
| CU12 | A disposable console and the signed app exchange authenticated heartbeats with a synthetic lease. After the first ping is answered, the test kills that console. The app must drop its mirror and log the pause and local Stop within three seconds. The harness reopens the store and checks late replay through the ledger. This does not test automatic replay on reconnect. |
| CU26 | A hosted runner has one graphical session. After native verification, the harness substitutes a second peer session ID, keeping the console session intact. The console must refuse the connection before issuing a challenge, drop its lease and revoke the grant and launch. A real user switch remains a separate check. |

## CU13 · Revoke macOS access during use

**Manual on a dedicated test Mac.** If no View grant can be established, record CU13 as blocked. A green workflow cannot establish a pass.

1. Use a dedicated test login, a disposable local project and the signed interactive build under review. Record its commit and the macOS version. Use a synthetic document in an allowed app. Close personal windows.
2. In **System Settings → Privacy & Security**, confirm Toolroll has **Screen & System Audio Recording** (Screen Recording on older systems) and **Accessibility**. Start with both enabled. Follow any required restart before the run.
3. Pair in **Toolroll → Settings → Connection & Account → Computer use**. Approve View for the test project and app, select only the fixture window and grant View for this run. Confirm a fresh screenshot and accessibility read succeed. Record the grant ID.
4. While the lease is active, turn off **Accessibility** for Toolroll. Keep the process running. If macOS requires a restart before revocation takes effect, record the mid-run case as blocked. A restart alone tests a different condition.
5. Request another accessibility read on the same grant. At the next revalidation, verify that no new observation is returned, the lease is gone, the grant is revoked with `permissions_changed`, and Needs you shows **Permissions changed**. Verify that Resume cannot restore the grant.
6. Restore access and start a fresh run with a new grant. Repeat steps 4 and 5 for **Screen & System Audio Recording**, requesting a screenshot. Verify restoring access alone never revives either grant.
7. Stop the test run, revoke the test pairing and restore the test login’s original privacy settings. Record pass, failure or blocked separately for each permission, with the grant state and reason. Omit screen contents and signing information.

## Check live View separately

The signed fixtures use fake window, permission, Accessibility and input sources. They cannot verify macOS notification delivery, Accessibility coverage in either pilot app or live ScreenCaptureKit isolation.

With a synthetic document and a second window in the same app, grant the first window only. Check that neither the picture nor the text tree contains the second document. During a pending read, move the mouse, then repeat with keyboard input and focus on a native secure field. Verify that each event pauses viewing, the old read never arrives, and Resume shows a local preview. Choose Continue, take over, then choose Stop computer use from Hand back. Also check ⌘⎋ after losing the console connection. Record the results without saving window content.
