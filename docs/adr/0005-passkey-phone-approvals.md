# Passkey-Backed Phone Approvals via Paired Devices

High-trust actions initiated from the native iOS companion app — approving a Task plan (`Approve`), accepting a result (`Accept`), landing onto a local branch (`Land`), and merging a pull request (`Ship`) — extend [ADR 0003](0003-browser-only-step-up-for-approvals.md) using WebAuthn Passkeys (`"passkey"` in `src/person-proof.ts`) verified locally by the Workspace inside each verb's existing transactional authority gate. This ADR explicitly unshelves the passkey ceremony deferred in `docs/plans/chat-management.md` (§7, *The phone-approval passkey plan*), while preserving its policy invariant: whenever a project or Workspace enables a *"Passkey required for approvals"* policy, `chat-code` approvals are also refused.

Paired devices connect on a dedicated `paired-device` identity over an end-to-end encrypted Noise `IKpsk2` channel and are **never** treated as local loopback requests (`src/public-access.ts:requestFromThisComputer`). Every high-trust action requires a fresh, single-use, verb-specific server challenge bound to the exact target and digest (`Approve`, `Accept`, `Land`, and `Ship` each carry distinct canonical challenge payloads and human-readable wording so one assertion can never stand in for another). The one bounded exception is the approval lease for routine approvals and accepts (see *Passkey Prompt Window* below); `Land`, `Ship`, publishing, protected work, release, exceptions and second-approver votes always need a live assertion.

## Per-Verb Wiring & Transactional Authority

Each verb routes into its real domain function rather than a parallel ledger writer:

1. **`Approve` (`src/scope.ts:approve`)**: Extend `approve()` with an optional `passkey` proof input (parallel to `chat?`). Inside `store.transact()`: re-verify account standing (`approver` role, `accountCanAccess`, non-revoked) and active `paired-device` standing (`recoveryGeneration`), verify the WebAuthn assertion against a registered credential owned by `by`, atomically consume the single-use `approve` challenge bound to `(taskId, sawDigest, deviceId, credentialId)`, run every existing check (scope digest, release hold, CI hold, separation-of-duties votes, org policy), write the structured `APPROVAL_PROOF` row (`outcome: "passkey"`), and seal under basis `"password"`.
2. **`Accept` (`src/assignment.ts:acceptAndCompleteAsOperator`, with `completeAndOpenPullRequest` when publishing)**: Inside its `store.transact(() => store.savepoint(...))`, verify `VerifiedApprover` standing, active `paired-device` standing, and the WebAuthn assertion; atomically consume the single-use `accept` challenge bound to `(taskId, runId, receiptDigest, noteHash, publish, deviceId, credentialId)`; record a structured `passkey` proof row (`action: "accept proved"`, `outcome: "passkey"`) alongside `store.acceptProof(...)`, `ACCEPT_ACTION`, and `finish(digest)`.
3. **`Land` (`src/local-landing.ts:land`)**: Extend `LandAuthority` (`src/local-landing.ts:68`) with `{ kind: "passkey"; who: VerifiedApprover; proof: PasskeyLandProof }`. Verify the WebAuthn assertion before running hardened git preparation, then atomically consume the single-use `land` challenge bound to `(taskId, plan.key, into, undo, deviceId, credentialId)`, re-verify account/device standing in `stillStands()`, and write the structured `passkey` proof row inside the same `store.transact()` that records `LAND_INTENT` or `LAND_HANDOFF`.
4. **`Ship` / Merge PR (`src/pull-request-flow.ts:mergeAsPerson`)**: Extend `mergeAsPerson()` to accept either password auth or a verified passkey assertion. Before executing `gh pr merge` (after `mergePullRequest`'s existing release/Flexible/archive guards), atomically consume the single-use `ship` challenge bound to `(runId, taskId, prNumber, headSha, method, anyway, deviceId, credentialId)`, re-verify account/device/project standing, and record the structured `passkey` proof row (`action: "merge proved"`, `outcome: "passkey"`) in the reservation transaction.

## WebAuthn Verification Rules & Honest Attribution

Apple's Associated Domain (`webcredentials:toolroll.dev`) only permits the iOS app to invoke `ASAuthorizationController` for `toolroll.dev`; it performs no verification. The Mac daemon verifies every registration and assertion locally:

- **Unique `user.id` per `(workspaceId, accountName)`:** Because every Mac shares `rp.id = "toolroll.dev"` and Apple replaces an existing passkey if the same `(rpId, user.id)` registers again, the Mac derives an opaque 32-byte `userHandle`:
  `user.id = SHA-256("toolroll-passkey-user-v1\0" || utf8(workspaceId) || "\0" || utf8(accountName))`.
  Each Mac/workspace therefore gets its own distinct passkey entry in iCloud Keychain without overwriting another Mac's credential.
- **Registration (explicit signed-in Mac act after pairing confirmation):**
  - The Mac act opens a 5-minute, in-memory enrollment window for the account. It is either *Settings → Phone → Passkey approvals → Set up* (password typed again), or the approver's pairing confirmation on the Mac (*Codes match*, in the signed-in session that typed the password to start that pairing; the line under the button says it also opens passkey setup, and the confirmation opens it only when the form it was sent from carried that line). It opens only when the account is a passworded approver at the session's generation with no active passkey, and binds it to the device just paired, so no other phone of the account can register through it. A paired phone can never open a window itself. If that pairing does not finish, the device never becomes active, so it can't use the window, and Settings → Phone closes that window, by its own id, when it shows the outcome. A newer window, from another pairing or a later Set up, stays open.
  - Server issues a 32-byte random registration challenge (`TTL 120s`, single-use), stored with `(challenge, workspaceId, accountName, deviceId, recoveryGeneration, expiresAt)`, and returns creation options: `rp: { id: "toolroll.dev", name: "Toolroll" }`, `user: { id: userHandle, name: accountName, displayName: workspaceLabel }`, `pubKeyCredParams: [{ type: "public-key", alg: -7 }]` (ES256 / P-256 only), `authenticatorSelection: { residentKey: "required", userVerification: "required" }`, `attestation: "none"`.
  - Verification inside `store.transact()`:
    1. Load the pending registration challenge and verify it exists, **is not expired**, has not been consumed, and matches the authenticated session's `(workspaceId, accountName, deviceId, recoveryGeneration)`.
    2. Verify `clientDataJSON.type === "webauthn.create"`, **constant-time compare `clientDataJSON.challenge` against the issued registration challenge**, verify `clientDataJSON.origin === "https://toolroll.dev"`, and verify `authData.rpIdHash === SHA-256("toolroll.dev")`.
    3. Verify flags **`UP=1`**, **`UV=1`**, **`AT=1`**, and a valid on-curve P-256 COSE public key (`kty: 2`, `alg: -7`, `crv: 1`).
    4. Verify **`credentialId` is brand new** (reject if `credentialId` already exists in `account_passkeys`).
    5. **Atomically consume the registration challenge** and insert `{ credentialId, workspaceId, accountName, userHandle, publicKeySpki, signCount, createdAt, recoveryGeneration }` into `account_passkeys` (separate from `paired_devices`).
- **Assertion:**
  - Server MUST send `allowCredentials` listing only the active `credentialId`(s) registered for `(workspaceId, accountName)` on this Mac (preventing ambiguity when a user pairs multiple Macs under `toolroll.dev`).
  - Verification: `clientDataJSON.type === "webauthn.get"`, `clientDataJSON.challenge === base64url(SHA-256(canonicalActionChallenge))`, `clientDataJSON.origin === "https://toolroll.dev"`, `authData.rpIdHash === SHA-256("toolroll.dev")`, flags **`UP=1` AND `UV=1`**, `response.userHandle` matches the stored `userHandle` for `(workspaceId, accountName)` (required for our resident credentials), valid ECDSA-SHA256 signature over `authData || SHA-256(clientDataJSON)`, and `signCount` policy: accept `0 → 0` (standard for Apple synced passkeys), otherwise require strictly increasing `newSignCount > storedSignCount` and persist the new count.
- **Honest wording & threat limits:** iOS passkeys sync via iCloud Keychain and carry `attestation: "none"`, so `UV=1` proves only that **a passkey registered to this account reported user verification** — NOT that the key is non-exportable hardware on one specific phone, and NOT that biometrics were used (iOS `UV=1` also accepts the device passcode, so someone who observed the passcode can satisfy `UV=1`). Proof rows record the passkey credential and the transport `pairedDeviceId` separately: `{ v: 1, at, generation, digest, verb, cred, deviceId, uv: true, be, bs }`, and audit wording states *"Passkey user verification"*, never *"Face ID"* or *"hardware-proven phone"*.

## Passkey Prompt Window (Approval Lease)

Prompting for a passkey on every routine approval makes triage tiring, so routine approvals may ride on a short **approval lease** started by a live assertion. High-impact acts never do. This is a deliberate, bounded exception to "every high-trust action requires a fresh assertion" above; everything outside the list below still needs a live assertion right now.

- **The setting:** Mac `Settings → Phone → Passkey prompt`: `Every approval [0]` · `Once per 15 minutes [15, default]` · `Once per hour [60]`. It is one workspace-wide value (`passkey_approval_policy`, scope `*`), so changing it is an **instance operator's** act, never an approver's: the route admits only an instance operator (`settings.phone-passkey-window`, step-up, cookie-only), and the handler proves the operator and the typed password again **inside the same transaction as the write**, and records an action-ledger row (`passkey prompt changed`, source `policy`, actor, `old → new`). Any change ends every open lease. Approvers who are not operators see the current value read-only. The 15-minute default matches the Mac's `FRESH_WINDOW_MS` for fresh-password approvals; **the 60-minute tier has no Mac precedent and is an owner decision** (kept because the owner chose it; a phone is lost or handed over more often than a Mac, so it is opt-in by the operator, audited, and never the default).
- **What can start a lease:** only a live assertion that was **verified and consumed** for a routine `task.approve` or a routine `task.accept`, or the explicit **unlock ceremony** below. The lease's credential, device, flags and start time come from the verified result, never from the client's payload. Nothing else starts one: not `Land`, `Ship`, publishing, a second-approver vote, an idempotent replay, or any refused or failed action.
- **What a lease covers:** a routine `Approve` that satisfies `scope.ts:freshlyApprovable` (one approver, standard permissions, not protected, not release, not quarantined), and a clean `Accept` with no exception owed, a result that is not protected, and `publish === false` (`outcome: "passkey-fresh"`).
- **What always needs a live assertion (never a lease):** `Land`, `Ship`, publishing (`Accept + Open PR`), protected scopes and protected results, release scopes, exception accepts, and second-approver votes. "Protected" is decided from the scope or result itself, independently of whether separation of duties is already satisfied (two approvals in, or a second person supplied, does not make protected work routine).
- **Where the lease lives:** in memory on the Mac daemon only, owned by the passkey gate (`src/companion/passkey-gate.ts`), keyed to `(deviceId, accountName, credentialId, accountGeneration, recoveryGeneration)` for a fixed span from the verified ceremony time (never extended by use). The domain gates look the lease up themselves; a caller cannot hand in its own "fresh" proof.
- **When it ends:** at its fixed expiry, and immediately on `passkey.lock` (*Lock approvals now* on the phone, or the app going to the background), passkey revocation, any change to the window on the Mac, device removal, password change, backup restore, or daemon restart. Leases are never written to disk.
- **A phone that leaves without locking:** an app that is killed or crashes never sends its leave-time `passkey.lock`. Two nets cover it. On the Mac, when a phone's last authenticated session closes and it hasn't reconnected (said hello again) within 2 minutes (`LEAVE_LOCK_GRACE_MS`, `src/companion/daemon.ts`), its window ends; a reconnect within the grace (a network blip, a path change) keeps it. On the phone, every launch owes each Mac a lock, sent at first contact, and nothing that could ride a window (approve, accept, resume, unhold, an irreversible answer, a card that needs unlocking) goes until the Mac confirms that lock (`ok && locked`); if it can't be confirmed after a bounded retry, the act asks for a live passkey instead.
- **The phone may only tighten:** *Always ask on this iPhone* makes the app request a live assertion for every approval (`forceFresh: true`), whatever the Mac allows. The phone can never widen the window.
- **Audit:** proof rows record `outcome: "passkey-fresh"` with `provedAt` (the time of the live assertion that started the lease) and the summary *"Passkey session window"*, so a reader can tell a leased approval from a live one.

### Unlock approvals when the app opens

With the phone setting *Unlock approvals when I open Toolroll* (default off: the app unlocks on write, so opening and reading ask nothing and the passkey is asked at the first approval), when it is on, opening the app performs **one live passkey assertion** for an `unlock` challenge bound to the device, the account and the Mac's current window minutes, worded *"Unlock approvals on <device> for N minutes"*. The Mac verifies and consumes it like any other assertion and starts the same in-memory lease a routine approve or accept would, with the same coverage and the same endings. Specifically:

- A local-only Face ID check (LocalAuthentication) **never** counts as approval: the Mac cannot verify it. Offline, it unlocks viewing only.
- With the window set to `Every approval [0]` on the Mac, an unlock is refused (viewing only); every approval asks.
- The lease never covers `Land`, `Ship`, publishing, protected work, release, exceptions or second-approver votes.
- Sending the app to the background locks it (`passkey.lock`) at once; the phone keeps its socket open for up to the same 2-minute grace so a quick app switch reads on without reconnecting.

### Each phone's own setting (v193, owner decisions 2026-11-29)

Each paired phone has its own approvals setting, kept on the Mac (`phone_approval_policy`) so the phone can't extend it:
*Ask every time*, or ask once and then stay unlocked for 15 minutes, 1 hour or 8 hours.
- **Choosing it.** A new pairing starts at 1 hour, written by the Mac's confirm. The phone shows the choice once after
  its passkey is set up, and Settings → Phone shows and changes it on both the phone and the Mac.
- **Changing it.** Asking more often needs nothing. Asking less often takes a live passkey bound to exactly the new
  setting on the phone (`passkey.policy`, challenge kind `policy`), or the password typed now on the Mac. Asking less often
  includes a longer window, and an older pairing's fixed window made renewable, even at the same minutes. Any change ends
  the phone's open window. The ledger records both policies ("fixed 15 min → renewable 60 min").
- **Older pairings.** A pairing from before v193 has no setting and keeps the workspace window above. The upgrade
  loosens nothing.
- **How the window behaves.** It opens for the shorter of what the passkey signed (an unlock may ask for less) and the
  setting. With a setting of its own, the window is renewed by each act that rode it, and only once that act committed
  (checking it is read-only). Renewal never goes past twice its span from the live passkey that opened it, nor past 12
  hours. It still ends on lock, leaving the app, revocation, restore and restart. Resume (`task.resume`), an unhold, a steer Resume and an
  irreversible answer may ride it, re-proved inside each write. A live resume opens it. Land, ship, publishing,
  protected work, release and exceptions still always ask, as above.

### "Passkey required for approvals" policy

`passkeyRequiredForApprovals` (`passkey_approval_policy.required`) is enforced where it is read: when set, `chat-code` approvals are refused. In this release **no route or UI sets it**: there is no console or phone control, so nothing in the product turns it on yet (its setter is exercised only by tests). Exposing it as a setting is future work.

## Considered Options

- **Custom raw keypair signing ceremony (non-WebAuthn)**: Duplicates WebAuthn challenge/origin/counter semantics, cannot hardware-back X25519 keys in Secure Enclave (P-256 only), and creates a second approval ceremony beside `"passkey"` in `src/person-proof.ts`.
- **In-app system browser sheet (`ASWebAuthenticationSession`) for every approval**: Keeps ADR 0003 unchanged, but requires every user's Mac to expose a publicly reachable HTTPS origin or forces a web redirect on every pocket decision.
- **Re-use the paired connection's Noise session key for approvals**: Collapses read/steer access and irreversible approval authority into one session key.

## Consequences

- Every user's Mac verifies passkeys bound to `rpId: "toolroll.dev"` with zero per-Mac HTTPS certificates.
- **Shared trust root & forks:** For official builds, `toolroll.dev` (AASA file + default hosted relay/push forwarder) and the official Apple Team ID form a single trust root for official app signing, `webcredentials:toolroll.dev` passkey association, and APNs delivery (though a compromised AASA alone still lacks a Workspace's pinned `macStaticPub`, `devicePsk`, `deviceRelayPriv`, and registered `credentialId`). Because Apple binds `webcredentials` and APNs `.p8` keys to a specific Team ID + Bundle ID, forks compiled under a different Apple Team ID cannot use official `toolroll.dev` passkeys or official APNs push and must configure their own Apple Team ID, AASA domain, RP ID, and APNs key. *(Apple's rules do not prevent a fork from connecting to the official WebSocket relay; whether forks are permitted there is solely governed by the relay operator's admission policy.)*
- Per [ADR 0001](0001-retire-all-credentials-on-restore.md), restoring a Workspace from backup unconditionally retires all `paired_devices`, `account_passkeys`, active Noise sessions, push subscriptions, and pending challenges.
- Over-the-air code updates (JS/bundle hot-patching) are prohibited on builds that can approve; approval UI ships exclusively inside signed App Store / TestFlight native binaries.
