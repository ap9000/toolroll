# Verify computer use on a Mac

Run **Actions → Mac computer use → Run workflow** on a reviewed commit. The manual lane needs the same Developer ID secrets as the Mac release. It builds a universal app with a verification-only entry point, signs it, compares its team with the console’s pinned team, and builds the native relay. It publishes no app or other artifact. A missing identity, a team mismatch or a skipped automated case fails the job.

Only the lane sets `TOOLROLL_SIGNED_MAC_TESTS=1`. The app uses an ephemeral key and a disposable console database. The normal app has no verification entry point. No test requires an enrolled Keychain key or screen access.

| Check | Evidence |
| --- | --- |
| CU1 | The relay accepts the signed process and rejects its ad-hoc copy as unsigned before reading the stream. Both can read the fixture’s instance secret. The peer unit tests cover replay of a stolen hello. |
| CU7 | Both bundles have valid signatures and the same bundle identifier. Only the original satisfies the app’s Developer ID requirement. The replacement is re-signed ad hoc. Mid-View replacement belongs to CU-1. |
| CU12 | A disposable console and the signed app exchange authenticated heartbeats with a synthetic lease. After the first ping is answered, the test kills that console. The app must drop its mirror and log the pause and local Stop within three seconds. The harness reopens the store and checks late replay through the ledger. This does not test automatic replay on reconnect. |
| CU26 | A hosted runner has one graphical session. After native verification, the harness substitutes a second peer session ID, keeping the console session intact. The console must refuse the connection before issuing a challenge, drop its lease and revoke the grant and launch. A real user switch remains a separate check. |

## CU13 · Revoke macOS access during use

**Manual, pending a build with live View.** CU-0 can connect but cannot read a window. If no View grant can be established, record CU13 as blocked. A green workflow cannot establish a pass.

1. Use a dedicated test login, a disposable local project and the signed interactive build under review. Record its commit and the macOS version. Use a synthetic document in an allowed app. Close personal windows.
2. In **System Settings → Privacy & Security**, confirm Toolroll has **Screen & System Audio Recording** (Screen Recording on older systems) and **Accessibility**. Start with both enabled. Follow any required restart before the run.
3. Pair in **Toolroll → Settings → Connection & Account → Computer use**. Approve View for the test project and app, select only the fixture window and grant View for this run. Confirm a fresh screenshot and accessibility read succeed. Record the grant ID.
4. While the lease is active, turn off **Accessibility** for Toolroll. Keep the process running. If macOS requires a restart before revocation takes effect, record the mid-run case as blocked. A restart alone tests a different condition.
5. Request another accessibility read on the same grant. At the next revalidation, verify that no new observation is returned, the lease is gone, the grant is revoked with `permissions_changed`, and Needs you shows **Permissions changed**. Verify that Resume cannot restore the grant.
6. Restore access and start a fresh run with a new grant. Repeat steps 4 and 5 for **Screen & System Audio Recording**, requesting a screenshot. Verify restoring access alone never revives either grant.
7. Stop the test run, revoke the test pairing and restore the test login’s original privacy settings. Record pass, failure or blocked separately for each permission, with the grant state and reason. Omit screen contents and signing information.

CU14 requires live View and a person moving the mouse. It belongs to CU-1.
