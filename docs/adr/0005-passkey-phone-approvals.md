# Passkey-Backed Phone Approvals via Paired Devices

High-trust actions initiated from the native iOS companion app — approving a Task plan (`Approve`), accepting a result (`Accept`), landing onto a local branch (`Land`), and merging a pull request (`Ship`) — extend [ADR 0003](0003-browser-only-step-up-for-approvals.md) using WebAuthn Passkeys (`"passkey"` in `src/person-proof.ts`) verified locally by the Workspace inside each verb's existing transactional authority gate. This ADR explicitly unshelves the passkey ceremony deferred in `docs/plans/chat-management.md` (§7, *The phone-approval passkey plan*), while preserving its policy invariant: whenever a project or Workspace enables a *"Passkey required for approvals"* policy, `chat-code` approvals are also refused.

Paired devices connect on a dedicated `paired-device` identity over an end-to-end encrypted Noise `IKpsk2` channel and are **never** treated as local loopback requests (`src/public-access.ts:requestFromThisComputer`). A live passkey either confirms a single act or explicitly unlocks changes on this phone. The daemon verifies the scope at the point of use.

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

## One passkey per phone session

The owner approved extending the existing in-memory lease. Only an unlock with coverage version 1,
15 idle minutes and the signed hard cap can open a session. The prompt says “Unlock changes on
Studio iPhone for up to 1 hour”. Old assertions keep their narrow approval scope. A phone uses the
new binding only when the Mac offers `passkey.session.v1`. No setting or grant migrates.

| Proof | Changes |
| --- | --- |
| Session | Models, agents, project and phone settings, terminal access, starting and typing in a terminal |
| Session | Routine approvals and results, archive, edit request, close ordinary findings, answers, send back, holds, resume, decline, retry, workflow decisions, starts and edits, Lead controls and unlockable cards |
| Session with confirmation | Open a pull request, merge, land or undo an ordinary landing |
| None | Stop a running task or the Lead’s answer, on protected work too |
| Live for one act | Release terms anywhere, protected plans or results, blocker and protected finding waivers, exception accepts, merge anyway, second votes |
| Live for one act | In Secure mode, a landing that updates the project folder’s files, its undo and its recovery |
| Live for one act | Secrets, keys, sign-in values, Toolroll updates and rollback, weaker rules, Fast approvals, passkey setup and pairing |

The daemon maps phone methods and card operations in `src/companion/phone-policy.ts` to
`PHONE_COVERAGE` in `passkey-gate.ts`. It refuses unknown acts. A workflow with protected work,
automatic merging or a new schedule requires a live passkey. Browser input needs an unlock.
The Mac verifies ordinary text fields in the browser at insertion. Passwords and uncertain fields
need a live passkey. A secret proof is spent with its write or durable claim after checking receipts.

For controls without an existing challenge, `passkey.act.v1` binds one confirmation to a salted
digest of the method and exact request. Ask every time uses this without opening a session.
An older phone can still use its original approvals window for routine work, including previously
available taps to pause a schedule, leave merging to a person or choose a reviewed option.
Those taps cannot add powers or authorize a workflow decision. When the phone cannot supply
a required proof, the Mac tells the person to update the iPhone app.
A session never grants project or terminal access. The original domain gates check authority and
the displayed revision, digest and target in the write. Publishing binds the receipt and destination
at the durable publication request. Landing binds the plan key, branch and direction. Merge checks
repository, pull request, head, base and method after the GitHub read and checks the session again
before dispatch. GitHub can condition the merge on the head but cannot atomically pin the base.
A retarget reported afterward is recorded as merged elsewhere. A session proof records
`passkey-fresh` and the time of the original user verification.

The lease belongs to a Noise device, account, credential and their generations. Restart, removal,
revocation, password change and restore invalidate it. Ask every time disables the window. Once
per session caps old 15-minute choices at 15 minutes and both 60 and 480 at one hour. Always ask
on this iPhone takes precedence. Active use never moves the hard deadline. A committed covered
act, terminal input or a foreground tap or scroll (at most one touch per minute) resets the idle
deadline. Reads, notifications, streams and reconnects do not.

The daemon takes the earliest deadline, including two minutes from backgrounding or losing the
last authenticated link. During either absence the session cannot authorize work. A modern phone
settles any owed lock before sending a foreground return. A backward clock step ends the session,
and elapsed monotonic time bounds the remaining lifetime even between wall clock samples. End session on
the Mac and Lock now on the phone clear authority immediately. Terminal input checks it per batch.
The signed-in operator or the phone’s own account can end a session without another password.

iOS may suspend or kill the app before it reports a lock. Protected data can become unavailable
after the screen locks and the callback or a short background task cannot guarantee network
delivery. The app discards local authority and owes a lock until the Mac acknowledges it, including
on launch. The daemon’s absence deadlines cover missed messages once it observes absence. They
cannot guarantee instant detection of an offline screen lock.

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
