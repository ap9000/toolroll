# Toolroll phone connection: direct and pinned by default, relay and passkey opt-in

**Status:** plan, nothing built.
- **Revision 3.** It folds in Alex's answers to the four open questions (2026-11-30) and the second, final read-only Codex review (see the end of §9).
- Revision 2 answered review 1 (NO-GO, 15 findings, marked **[R#n]**). Revision 3 removes the in-place migration those findings mostly concerned.
- Review 2 (NO-GO, 9 findings, all within Alex's decisions) is folded in here and marked **[F#n]**.

**Repo:** `the repo`, branch `refactor/loc-reduction` at `93b2de4d`.
**Reference:** Infinitary (`infinitary-labs/infinitary-apps`, MIT): `docs/connection.md`, `docs/devices.md`, `docs/ios.md`, `docs/phone-push.md`.

**Alex's decisions:**
1. "Do their pairing thing and I wanna simplify our remote connection! The relay is cool as an optional change, but let's just do what everyone else does for the standard connection."
2. "Let's make the face id passcode part an extra as well -- it might annoy some people." Passkey approvals become opt-in per phone; a newly paired phone has them off.
3. **Answers to the open questions:**
   - **No in-place migration.** The app isn't on TestFlight yet, so the only paired phones are Alex's dev installs. They get a one-tap "Pair again". The old direct Noise path and the relay's `pair` role are deleted **in this same release**, so there is no P9.
   - **No "codes match" step.** Pairing is the QR or the link alone, as in Infinitary. Cheap protections that add no step are kept.
   - **Pairing only on the same Wi-Fi or over Tailscale.** The relay never pairs.
   - **A new phone's default approval scope is Everything,** releases included.

---

## 0. Summary

- **Standard connection.** One WebSocket over **TLS 1.3 with mutual authentication**, directly to the Mac on a private network only: the LAN, Tailscale's address, or loopback.
  - Each side has a P-256 key and a self-signed certificate.
  - Each side trusts the other by **SHA-256 SPKI pin**, never by a certificate authority.
  - No session resumption. No Noise on this path (§2.4).
- **Relay.** It stays as the **opt-in** "Connect from anywhere", with **Noise IKpsk2 end to end, unchanged**.
  - A phone gets its relay credentials inside the pinned TLS session.
  - The relay never carries a pairing. Its `pair` role is deleted in this release.
- **Pairing.** A QR code or a `toolroll://join?...` one-time link, **shown only by Toolroll on the Mac** (Settings → Phone or `toolroll phone pair`).
  1. The phone makes its key in the Keychain.
  2. It preflights each address with a pinned, non-mutating request, Tailscale first. A wrong pin ends the join before the code is sent.
  3. It spends the code with one POST and is paired. There is no confirm step.
  - What protects it:
    - the code works once, for **5 minutes**;
    - only on a private network;
    - **Stop** revokes a code that was seen but not used;
    - the Mac shows **"New phone paired: <name>"** with **Remove**, and records it in its audit ledger.
  - "Nearby" (Bonjour) only suggests an address.
- **Approvals.** Gate 1 standing is unchanged on every transport. Gate 2 gains a **device-key signature** proof:
  - A new phone defaults to it with **scope Everything (releases included)**. The phone signs the server's opaque one-time challenge with its pinned key.
  - Passkey approvals (with their 0, 15, 60 or 480-minute windows) are one step away.
  - A per-phone scope (Everything, Routine only, Nothing) is enforced when each proof is used.
- **Existing phones.** The schema migration retires every paired row with the existing reason `migration`.
  - The updated app sees a record from before the change and shows "Toolroll changed how your iPhone connects. Pair again", with one button that opens the scanner.
- **Code size.** Roughly **line-neutral** in one release, excluding tests: about 2,350 lines deleted and about 2,350–2,600 added across TypeScript and Swift (§3). The win is simplicity, not size. Re-estimate after P0.
- **Effort.** About **24 agent-days**, as a range of 21 to 30, re-estimated after P0 (§8).

---

## 1. Current state map

### 1.1 Mac (TypeScript, `src/companion/`)

| File | Lines | What it does |
| --- | --- | --- |
| `daemon.ts` | 1765 | `CompanionDaemonEngine`:<br>(a) the **pairing state machine**: QR v2 → Noise pairing msg1 → `pair.ready` → SAS → `confirmPairing` (pending row, `deriveDevicePsk`, relay admission) → RES with `pskEntropy` → `pair.done`, plus the contested-socket rules;<br>(b) **sessions** over Noise: msg-1 replay cache, padded msg2, authenticated refusals, rekey;<br>(c) **RPC dispatch**: allowlists, standing re-read every 250 ms and swept every 1 s, stream guard, pacing, watches;<br>(d) **leave-lock**: a phone gone 2 minutes has its passkey windows cleared. |
| `direct-server.ts` | 213 | Plain HTTP + `ws` on `0.0.0.0:4199` (fallbacks 4200–4209). Peer-address pre-filter (loopback, RFC 1918, any `100.64/10`), caps and rates. Routes: `/v1/health` (machineId) and `/v1/direct?role=pair\|device&id=`. |
| `noise.ts` | 602 | IKpsk2, pairing and session prologues, SAS and PSK derivations, machineId, passkey user handle. |
| `framing.ts` | 622 | Frames, streams, credit, chunking, pacing, budgets. Transport-agnostic. |
| `relay-auth.ts`, `relay-core.ts`, `relay-server.ts` | 164 + 732 + 457 | Relay tokens (roles `daemon`/`pair`/`device`), envelope, `RelayRoom` (shared with the Cloudflare Worker), reference relay. |
| `service.ts` | 670 | Starts direct and hosted on their own; keeps the relay's admitted set (PUT/POST/DELETE); heartbeat; tailnet address; Bonjour. |
| `paths.ts` | 111 | `ws://<private v4>:<port>/v1/direct` and `wss://<relay>/v1/connect` grammar; address discovery. |
| `bonjour.ts` | ~70 | `dns-sd -R … _toolroll._tcp … m=<machineId>`. |
| `access.ts` | 231 | Phone access on/off, relay choice, direct port. |
| `store.ts`, `schema.ts` | 605 + 582 | `companion_host_keys` (Noise static, relay Ed25519, machineId).<br>`companion_paired_device`: Noise static, relay pub and PSK, all `NOT NULL`; generations; pending/active/retired; 30-day tombstones; the `revoked_reason` CHECK includes `migration`.<br>Restore retires everything (ADR 0001). |
| `passkey-gate.ts`, `webauthn.ts`, `actions.ts` | 543 + 538 + 938 | Gate 2:<br>- registration and enrollment windows;<br>- `approval.challenge` with per-verb bindings;<br>- check and consume;<br>- leases;<br>- the per-phone window `phone_approval_policy` (v193) with a workspace window fallback;<br>- `passkeyRequiredForApprovals`. |
| `chat*.ts`, `work.ts`, `canvas.ts`, `browser.ts`, `reads.ts`, `attachments.ts` | | Route handlers behind the same dispatch. |

Server pages:
- `src/server/settings-phone.ts` (572 lines): password → QR on the POST answer, a polled view, "Codes match — pair", phones, approvals, passkeys. Retired-reason words: `migration` reads "Signed out by a Toolroll update".
- `src/server/phone-engine-api.ts` (137 lines).
- `src/qr.ts`: the dependency-free QR encoder, terminal included.
- `src/action-ledger.ts`: the audit ledger, with source `access`.

Mac app (`mac/`):
- No companion pairing UI today. `PhonePairSheet` pairs Telegram, Slack and Discord.

Relays:
- `relay/cloudflare`, `relay/reference`, `relay/PROTOCOL.md`.

### 1.2 Phone (Swift)

| File (`ios/Packages/ToolrollCompanionCore/Sources/ToolrollCompanionCore/`) | Lines | What it does |
| --- | --- | --- |
| `CompanionRelayClient.swift` | 1463 | `actor CompanionRelayClient` for both paths.<br>- `URLSessionCompanionSocket`.<br>- `dial()`: health probes → Bonjour → direct Noise → hosted fallback.<br>- `attempt()` (Noise + `device.hello`).<br>- `pair(qr:…)` and `PairingLink`.<br>- Reader and writer through Noise (`:1124`); reconnect fences. |
| `CompanionNoise.swift` | 500 | Initiator, transport, pairing and SAS derivations. |
| `CompanionFraming.swift`, `CompanionWire.swift` | 135 + 172 | Frames, msg2 padding, session-end codes, refusal parsing. |
| `CompanionPaths.swift` | 208 | Path rules, `URLSessionHealthProbe`. |
| `CompanionBonjour.swift` | 137 | `NWBrowser`, TXT `m` match. |
| `CompanionModels.swift` | 188 | `PairingQRPayload` v2. |
| `CompanionClient.swift` | | `CompanionKeychain` (`mac.<id>.{device.psk, phone.noise.priv, device.relay.priv}`, ThisDeviceOnly), `CompanionRelayAuth`. |
| `CompanionMacs.swift` | 513 | `PairedMac`, `CompanionPairingStore` (≤ 8, `macs.json` v2), `CompanionMacPin`, legacy migration precedent. |
| `CompanionSessions.swift` | 282 | `MacSession`, fences, lock debt (`payOwedLock`/`settleLock`). |
| `CompanionApprovals.swift` | 640 | `AppLockPolicy`: `.none`, `.passkey(minutes)` or `.deviceOwner`; `unlockOnOpen` on by default. |
| `CompanionPasskeyModels.swift` | 606 | `PhoneApprovalPolicy`, `WebAuthnAssertion`, `ChallengeBinding`. |

Elsewhere on the phone:
- **App target:** `AppState.swift` (2563 lines), `WelcomePairingView.swift` (823, including the SAS progress view), `PasskeyManager`, `DebugSoftPasskey`.
- **`Info.plist`:** ATS `NSAllowsLocalNetworking` only; Bonjour `_toolroll._tcp`; URL scheme `toolroll`.
- **Tests:** `FakeMac` (Noise responder); UI journeys against seeded Macs (`--pair-payload`).

### 1.3 Layers today

```
phone ─┬─ direct: ws://<private ip>:4199/v1/direct ─────────────┐
       └─ hosted: wss://relay/v1/connect ─ relay ─ daemon leg ─┤
                      Noise IKpsk2 (pair | session) in the engine
                      → frames → allowlists → Gate 1 standing → Gate 2 passkey
```

---

## 2. Target architecture

### 2.1 Layers

```
phone ─┬─ STANDARD: TLS 1.3 mTLS, pinned both ways ─ wss://<private ip>:4199/v2/connect ─┐
       │            (no Noise; frames ride binary WS messages)                            │
       └─ OPT-IN RELAY: wss://relay (CA TLS) ─ Noise IKpsk2 session (unchanged) ──────────┤
                                                                                          ▼
                   engine: same frames → same allowlists → Gate 1 standing → Gate 2 proof
                                                          (device signature | passkey, per phone)
```

The engine becomes **"authenticated peer plus frames"**. A peer gets its principal in one of two ways:
- **Verified link (TLS).** The listener has matched the client certificate's pin to a live row.
- **Noise link (relay only).** The IKpsk2 session handshake, as today. The engine's `pair` role is deleted.

Everything after `device.hello` runs through the same `handleSessionFrame`: allowlists, standing cache, Gate 2, pacing, watches.

**Authenticated-peer lifecycle is separate from Noise cipher state [R#12].** Today `session === null` doubles as "not authenticated": `sweepDeadlines` skips such peers (`daemon.ts:1676`), dropping the standing sweep, assembly expiry, pacing timeouts and stalled-watch cleanup, and `emit` refuses them (`:1610`).

The split:
- `ActivePeerConn` gains `authenticated`, `codec: NoiseCodec | PlainCodec` and `transport: "tls" | "relay"`.
- Receive, emit, sweep and cleanup key on `authenticated`. Only seal/open and rekey key on the codec.
- Leave-lock arms by the phone's **approval mode** (passkey phones only), not by transport.
- `transport` is **trusted provenance**: set at admission by the link, passed to handlers as `ctx.transport`, never from the phone. `device.relay.enroll` requires `tls` [R#8].

### 2.2 Keys, identity storage and pin format

- **Pin.** Base64url (no padding) of SHA-256 over the DER SubjectPublicKeyInfo of an EC P-256 key: 43 characters, computed the same way on both sides.
  - On iOS: take the 65-byte X9.63 point from `SecKeyCopyExternalRepresentation`, check its length and its `0x04` prefix, prepend the 26-byte header `3059301306072a8648ce3d020106082a8648ce3d030107034200`, then hash.
  - A shared fixture, `test/fixtures/companion-tls-pins.json`, pins this.
- **The Mac's TLS identity.** Made on the first invite. Stored in `companion_host_keys` as new columns `tls_key` (PKCS#8), `tls_cert` (DER) and `tls_pin`.
  - The same storage rules as today: SQLite 0600 under the agent fence; deleted on restore (ADR 0001).
  - The certificate: `CN=Toolroll`, a 16-byte random serial, validity 2000–9999, self-signed `ecdsa-with-SHA256`. Neither side reads its name or dates.
  - Built by a dependency-free DER writer for this one shape (`src/companion/tls-identity.ts`, about 150 lines) and checked by Node's `X509Certificate`.
- **The phone's TLS identity.**
  - **One P-256 key per paired Mac.** Removing a Mac deletes its key.
  - Keychain `kSecClassKey` and `kSecClassCertificate` under that Mac's prefix: `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`, `kSecAttrSynchronizable = false`, the app's own access group.
  - A `SecIdentity` is read back through `kSecClassIdentity`.
  - A key without its certificate gets a certificate reissued for the same key; the key is never rotated.
  - The certificate comes from a matching Swift DER writer (`CompanionTLSIdentity.swift`), with a cross-parse fixture shared with TypeScript.
  - Secure Enclave keys are a later option, not v1.
- **The Mac's device row.** `companion_paired_device` gains `tls_spki` (DER; needed to verify approval signatures, §2.9) and `tls_pin` (UNIQUE where not null).
  - The Noise columns (`phone_static_pub`, `device_relay_pub`, `device_psk`) become **nullable**, set only by relay enrolment.
  - They are `NOT NULL` in the v187 DDL (`schema.ts:40-56`), so this is a table rebuild with the existing `rebuild()` pattern. The `revoked_reason` CHECK is unchanged, since `migration` already exists.
  - Null-aware readers:
    - `rowOf`;
    - `admittedDevices()` (`daemon.ts:763`), which feeds the relay's full-set PUT (`service.ts:490, 512, 608`). It lists **only rows with relay keys**; otherwise the relay refuses the whole set;
    - the relay session's message-1 lookup, which refuses a row with no Noise keys as `unknown`.

### 2.3 The listener

- **Same port as today.** 4199, then 4200–4209, or `TOOLROLL_PHONE_PORT`. No new firewall prompt.
  - TLS only: the listener accepts TLS 1.3 and nothing else. There is no plain HTTP route and no first-byte demux.
- **Binding.** Loopback and **each of this Mac's private addresses separately, never `0.0.0.0`**.
  - The addresses are the LAN addresses (`lanInterfacesOf`) and the Tailscale address (`readTailnetStatus`, which never runs the Tailscale app binary).
  - They are reconciled every 5 s. A change counts only after it holds for two looks.
  - **A `100.64/10` peer is accepted only on the socket bound to the Tailscale address.** Today any `100.64/10` peer on any interface passes, including a carrier-grade-NAT neighbour on a hotspot.
  - This is destination policy, not proof of the ingress interface: macOS uses the weak-host model. It narrows exposure; pinned mTLS decides who gets in.
- **TLS.**
  - `tls.createServer` with `minVersion = maxVersion = 'TLSv1.3'`, `requestCert: true` and `rejectUnauthorized: false`. A self-signed client certificate is expected, and OpenSSL still checks CertificateVerify, so possession is proven.
  - Pin admission happens only after the handshake completes. The client key must be EC `prime256v1`.
  - **No resumption [R#11].**
    - A socket for which `isSessionReused()` is true is destroyed in `tls.Server`'s `secureConnection` handler.
    - The listener hands a socket to its HTTP server (`httpServer.emit("connection", tlsSocket)`) only after that check, so no HTTP or upgrade code ever sees a resumed socket.
    - Also: no `newSession`/`resumeSession` handlers, and `SSL_OP_NO_TICKET`.
    - **P0 proves the real behaviour** on Toolroll's shipped Node/OpenSSL with an actual resumption attempt. Nothing assumes an option Node doesn't have.
  - One 5 s deadline covers the TLS handshake plus the request headers. Payload caps stay at `DIRECT_MAX_PAYLOAD`.
- **Only while needed.** The listener runs only while phone access is on **and** (a phone row is live **or** an invite is open). Bonjour follows the same rule.
- **Ownership and reconciliation [R#15].** One `PhoneListener` owns it all.
  - `startInvite` **awaits** the listener's start before it returns a link. With no bound private address it fails with "A phone has no way to reach this Mac yet: join a Wi-Fi network or turn on Tailscale."
  - **One port everywhere:** bind loopback first over the port range, then the same port on each private address.
  - **Partial failure:** an address that fails to bind is logged and **not advertised** (links, hello, Settings).
  - **One shared admission object** for socket caps, per-address rates and the deadline.
  - **Removing an address** closes only the sockets accepted on it.

### 2.4 Noise inside TLS on the direct path? No: drop it

Pinned mutual TLS 1.3 already gives each guarantee Noise IKpsk2 gives on a private-network link:

| Guarantee | Noise IKpsk2 today | Pinned mTLS 1.3 |
| --- | --- | --- |
| Confidentiality and integrity | ChaChaPoly AEAD | AES-GCM / ChaChaPoly AEAD |
| Forward secrecy | Ephemeral DH | ECDHE every handshake; no resumption; no 0-RTT |
| The Mac is the paired Mac | Phone knows the Mac's static key (IK) | Server-key pin checked before a byte of HTTP |
| The phone is the paired phone | Phone static + device PSK | Client CertificateVerify by a key whose pin is on a live row |
| Initiator identity hidden from passive observers | IK encrypts the initiator static | TLS 1.3 encrypts the client Certificate |
| Replay | 15-min message-1 cache | Fresh randoms per handshake; no 0-RTT |
| Binding to workspace and recovery generation | Session prologue | Row lookup by pin; `recovery_generation` checked by standing; restore deletes keys |

What Noise had that TLS lacks:
- **The device PSK.** It sat in the same phone Keychain as the static key, so it added nothing against phone compromise.
- **Uniform msg2 padding.** Under TLS, an unpaired client gets the same 401 whether or not a row exists, so nothing leaks.

**Dropped on direct, kept for the relay**, where TLS ends at an untrusted relay and Noise is the only end-to-end layer.

### 2.5 Endpoints (TLS listener)

| Request | Answer |
| --- | --- |
| Any request with an `Origin` header | 403, before anything else |
| `GET /v2/connect` that is not an upgrade (**preflight**) | **426**. Mutates nothing. Answered whatever client key was shown |
| `GET /v2/connect` upgrade, pin on a live row with standing | 101 → WebSocket, binary frames only. First RPC must be `device.hello` |
| … no client certificate, or an unknown pin | 401 (one body for both) |
| … retired pin, or standing gone | 403 `{refused: device_revoked \| account_revoked \| workspace_restored \| migration}`. Authenticated, because the phone pinned the Mac |
| `POST /v2/pair` | §2.6 |
| `GET /v2/pair` | §2.6: this client pin's claim status. Mutates nothing |
| Any other path | 404 |
| Other method / non-JSON / body over 4 KiB on `/v2/pair` | 405 / 415 / 413 |

Every answer carries `Cache-Control: no-store`. No CORS headers are sent.

### 2.6 Pairing

**The link**, which is also what the QR code encodes:

```
toolroll://join?v=3&at=100.101.2.3:4199&also=192.168.1.20:4199&key=<macPin>&code=<code>&m=<machineId>
```

| Part | Meaning |
| --- | --- |
| `v` | `3`. Any other value: "Update the Toolroll app", or for an old JSON QR "Update Toolroll on your Mac" |
| `at`, `also` | IPv4 literal `host:port`, private only (`10/8`, `172.16/12`, `192.168/16`, `100.64/10`, `127/8`). At most 1 + 7. Tailscale first, then LAN. Never a name, a public address or link-local |
| `key` | The Mac's TLS pin (43 characters) |
| `code` | 32 random bytes in base64url (43 characters). **Works once, for 5 minutes.** The Mac keeps only SHA-256(code), in memory |
| `m` | machineId, so the phone can replace a Mac it already has |

**Minting.** As today, only a signed-in **approver**, with the typed password (`settings-proofs.ts` `phone-pair`).
- One open invite per session binding. A new one revokes the previous one.
- The 32-phone cap is checked.

**Where the code is shown.** Only in Toolroll's own Settings → Phone page, in the answer to that password POST (sensitive, never cached, never on a GET), or in the terminal by `toolroll phone pair`.
- No log line, feed line, notice, error, audit row or notification carries a link or a code.
- There is no "Copy link" button. "Show link" reveals the text on that page for the rare paste case.
- The Mac doesn't handle the `toolroll` scheme.

**Revoking.** **Stop** on the page, Ctrl-C in `toolroll phone pair`, a new invite, or phone access turning off: each ends the invite at once. Expiry ends it at 5 minutes. A Mac restart forgets every open invite.

**The phone joins:**
1. **Parse** strictly (`CompanionJoinLink`).
   - A link that arrived by URL-open or paste is a proposal: the phone asks "Join the Mac at *<address>*?" first. That screen is the only defence against a drive-by link.
   - A scanned QR needs no extra tap.
2. **Make the key** for this Mac record (§2.2).
3. **Preflight** every candidate in parallel: a pinned `GET /v2/connect` with a 3 s deadline, expecting 426.
   - **A wrong pin at any candidate ends the whole join.** The code is never sent, and the phone says "Something else answered at your Mac's address."
   - A timeout or refusal drops that candidate.
   - Among those that answered, choose by link order (Tailscale first).
4. **Claim:** `POST /v2/pair {code, name, system:"ios", model}` on that one address, over the pinned socket that shows the phone's key.
   - **One claim transaction [F#1].** It replaces the rechecks `confirmPairing` does today (`daemon.ts:633, 681`). Inside one SQLite transaction the Mac checks:
     - the invite is open (not expired, not stopped, not superseded);
     - phone access is still on;
     - the **invite creator still stands**: the account exists, is not revoked, still has the approver role, and its account generation is unchanged;
     - the workspace recovery generation is unchanged;
     - the pin is eligible (not on any live or tombstoned row);
     - the 32-phone cap holds.
     
     Only then, **in the same transaction**, does it:
     - consume the invite;
     - insert the ACTIVE device row;
     - write the default `phone_approval_policy` row;
     - write the `phone.paired` ledger entry and the pairing notice (below).
     
     It answers **201 `{deviceId, macName}`**. A password change, access change or account change during the five minutes **ends every open invite at once**, the same hook that retires phones today, so a claim never inherits authority the minter has since lost.
   - **New claims and recovery are different [F#5].**
     - A **new claim** (no receipt for this code) needs every check above; it gets 401 `unknown`, 410 `expired`/`used`, 409 `paired` or 409 `full`.
     - **Recovery** applies when the code already has a committed claim *for this pin*. The answer is read from the **current row**:
       - row live and standing → 201 with the same `deviceId`;
       - row removed or retired → 410 `{refused:"removed"}`;
       - standing lost → 403 with the standing reason.
     - A retry **never** inserts a second row, reactivates a retired row, or resets the approvals policy.
     - Claim receipts are kept for the invite's lifetime plus 15 minutes (in memory); after that, recovery goes through `GET /v2/pair`.
     - The same code from **another** pin → 410 `used`.
   - No refusal echoes the code.
5. **Connect:** open `/v2/connect`. The first `device.hello` lists features, addresses and the phone's approvals mode.

**Durability and recovery [R#10]:**
- **Before the POST**, the phone saves a **provisional join**: the key, the Mac pin, the chosen address, and `state: claiming`. **The original code** is saved alongside it as a separate Keychain item (ThisDeviceOnly, not synchronized), so a same-pin re-POST is possible after a crash [F#4]. That item is deleted on 201, on a definite refusal, or once the invite's 5 minutes are past.
- **Definite refusal:** delete the provisional record and its key.
- **Unknown outcome** (timeout, app killed): keep it. Resume with `GET /v2/pair` on the saved address, then a same-pin re-POST if the invite may still be open.
- **201:** promote it to a full record in one atomic layout write (`promoteJoin`).
- **`GET /v2/pair` answers by client pin [F#4]:**
  - a pin on a live row → `{state:"paired", deviceId, macName}`, which is everything `promoteJoin` needs;
  - a retired row → `{state:"refused", reason}`;
  - anything else → `{state:"unknown"}`. The phone counts `unknown` as refused only after the invite's lifetime, and before then re-POSTs with the saved code.
- An existing full record's identity is never replaced by a join. Re-pairing a Mac makes a new key under a new prefix and swaps records only on 201.
- **The pin must match when a link names a Mac the phone already has [F#8].** A link carries both `m` and `key`, and a forged link chooses both, so a 201 only proves control of the server the link points at.
  - Joining with a link whose `m` matches an established v3 record but whose `key` differs is **refused before any preflight**: "This link is for a different key than the *Studio Mac* you already have. If you reset Toolroll on that Mac, forget it here first."
  - A retired v2 placeholder has no TLS pin to compare. Replacing it is the accepted first-pairing case (threat row 28).

**On the Mac when it pairs.**
- The Settings page, which follows the invite every second as today, switches to **"New phone paired: *Sam's iPhone* · just now"** with **Remove** next to it.
- **The notice is durable [F#7].** A new table, `phone_pairing_notices(device_id PK, paired_at, minted_by, acknowledged_by, acknowledged_at)`, is written **in the claim transaction**, so a crash can't leave an ACTIVE phone without its notice. Retries write nothing, so there is exactly one notice per device.
  - Every approver sees "New phone paired: *Sam's iPhone* · paired by *alex* · 2 min ago" on the console home and in Settings → Phone until **any approver** acknowledges it ("That was me") or removes the phone.
  - Today's console notices are display strings (`serve.ts:1743`); this one is read from the table.
- **Remove from the notice is open to every approver**, not just the phone's owner. That is a deliberate widening of today's owner-only Remove (`phone-engine-api.ts:67-71`) for unacknowledged new phones only. Elsewhere, Remove keeps today's rule.
- **Audit.** The ledger entry (source `access`, `phone.paired`: device id, name, minting approver, LAN or Tailscale, approvals defaults) is written in the same transaction. `phone.removed` is written on **every** removal path: Settings, notice, CLI, access turned off, password change and restore.
- The phone's row in Settings → Phone reads "Paired just now · Approvals: tap · everything".
- `toolroll phone pair` prints the same "New phone paired" line.

**What changes on the Mac.** `startPairing`, `pairingView` and `cancelPairing` keep their shapes for `settings-phone.ts`. `confirmPairing` and the SAS view are deleted. Behind them, a ~150-line `pairing-invites.ts` replaces the Noise pairing state machine. Statuses: `awaiting_scan` → `paired` | `cancelled` | `expired`.

### 2.7 Discovery ("Nearby")

- **The Mac** advertises `_toolroll._tcp` on the listener port only while a phone row is live or an invite is open.
  - The TXT is `v=3` alone, so no machineId is broadcast.
  - The instance name is "Toolroll", with a suffix only on collision.
- **The phone** browses only when asked: the first-screen "Nearby" line, or a reconnect where no saved address answers.
  - A found address is a **candidate**: the phone dials it with pinned TLS, and the saved pin decides.
  - Nearby can't pair: the code and pin come only from the QR or link.

### 2.8 Relay: opt-in "Connect from anywhere"

- **Mac-wide switch.** The existing hosted switch in Settings → Phone. Off unless turned on; `TOOLROLL_RELAY_URL=off` removes it.
- **The relay never pairs.** A phone pairs on the same Wi-Fi or over Tailscale.
- **Enrolment** happens over the **pinned TLS session**; `device.relay.enroll` is refused unless `ctx.transport === "tls"`:
  1. The phone makes its X25519 and Ed25519 keys and saves them as `relay: pending`.
  2. It calls `device.relay.enroll {noiseStaticPub, deviceRelayPub}`.
  3. In **one write transaction**, the Mac re-reads the row (active, generations unchanged, relay on) and then:
     - with no keys on the row: stores them and a fresh random 32-byte PSK;
     - with **the same keys**: keeps the stored PSK, so a retry after a lost reply gets the same PSK;
     - with **different keys**: refuses (`relay_already_enrolled`).
  4. After the commit, admission goes through the existing serialized path: a POST (`service.ts:244`), or owed to the next full-set PUT (`:605`).
  5. The Mac answers `{relayUrl, machineId, macStaticPub, psk, recoveryGeneration, admitted}`.
  6. The phone saves `relay: enrolled` atomically.
  - **When:** on any `device.hello` that lists `relay.available` while the phone holds no enrolled relay keys.
- **Off, on and URL change** are the Mac's job [R#9].
  - **Off:** `forgetMachineOnRelay` as today, keeping each row's keys; hello says `relay.available: false`.
  - **On again:** a full-set PUT re-admits every enrolled row.
  - **A new `TOOLROLL_RELAY_URL` [F#2]:** today's approval binding stays. The saved approval must match the relay (`access.ts:171, 175`; the Settings words at `settings-phone.ts:177`).
    - A changed URL leaves hosted access **off** until an operator approves the new relay in Settings → Phone.
    - Only then does that relay get the full set, and hello carries its URL.
    - Turning the same approved relay off and on keeps the reconciliation above.
- **Sessions:** unchanged (IKpsk2, the session prologue, the `device` token, envelopes, pacing, heartbeat).
- **Deleted in this release:** the `pair` role. That covers:
  - pair tokens, `pairMaxUses`, `perPairSession` replay rows and the `role:"pair"` `PEER_OPEN`;
  - in `relay-core.ts`, `relay-auth.ts`, the Worker, the reference relay and `PROTOCOL.md`.
  - The relay is **redeployed** with the release.
  - No published app uses the role (none is on TestFlight), so the order of Mac release and relay deploy doesn't matter.
- **Pushes (future).** Infinitary's `phone-push.md` shape fits unchanged:
  - the relay holds the APNs key (`/v1/register`, `/v1/push`);
  - the phone hands each Mac `{token, environment, grant, key}` over its authenticated session (`device.push.register`);
  - the Mac seals each card with AES-256-GCM, so the relay forwards bytes it can't read.

### 2.9 Approvals: Gate 2 with two proof methods (passkey opt-in)

**The rule.** Every challenge verb (`task.approve`, `task.accept`, `task.land`, `task.resume`, `passkey.policy`) still runs challenge → **proof** → `consume…` in the verb's own transaction. Only the proof varies, per phone:

| Method | What the phone sends | What the Mac checks | Windows |
| --- | --- | --- | --- |
| `device` (default) | ECDSA P-256 (DER) with the phone's pinned key for this Mac over `"toolroll-device-approval-v1\0" ‖ challenge`, where the challenge is the **same opaque random challenge** `approval.challenge` mints today. **[R#7]** The per-verb binding (digest, terms, destination, note hash, minutes) stays **server-side on the challenge row**, as for passkeys, so Swift never rebuilds it | Verify against `tls_spki`; then the same challenge-row, binding, standing and once-only consume as `checkPasskeyAction`/`consumePasskeyAction` | None: every act is a fresh signature, so no leases, leave-lock or lock debt |
| `passkey` (opt-in) | `WebAuthnAssertion` | `checkPasskeyAction`, unchanged | Per-phone 0 / 15 / 60 / 480 min, leases, leave-lock, lock debt, all unchanged |

**The three window-gated Gate 1 acts** (`task.unhold`, an irreversible `decision.answer`, steer-Resume) are not challenge verbs (`actions.ts:541`; no binding in `webauthn.ts:93`), so no new binding is added [R#6].
- In `passkey` mode they keep the lease check (`work.ts:426, 488`; `lead-doors.ts:815`).
- In `device` mode that check becomes "mode is `device` and the scope allows it", read **inside** the act's existing write transaction with its receipt/CAS.

  | Act | `all` | `routine` | `none` |
  | --- | --- | --- | --- |
  | unhold | allowed | allowed | refused |
  | steer-Resume | allowed | allowed | refused |
  | irreversible answer | allowed | refused | refused |

**Why a per-act signature for approvals.**
- Approvals are **person proofs** that release, deploy and protected-work rules count. A signature makes each one self-standing and transport-independent.
- It reuses the challenge pipeline.
- ADR 0005 rejected "re-use the session key for approvals". ADR 0008 records this per-act device-key signature as Alex's deliberate reversal, with scope and opt-in passkey as mitigations.

**What is persisted [R#4].** Ledger detail is read by `scope.ts:1921` and `approval-authority.ts:128`, and `store.ts:4202` truncates it at 300 characters.
- The proof row's detail stays compact and reader-compatible: `{v, at, digest, method:"device", device:<deviceId>}`.
- The full evidence goes to a new table, `phone_device_proofs(challenge_id PK, device_id, spki_pin, signature, verb, digest, at)`. It is written in the consume transaction and covered by restore retirement.

**Enforcement at consumption, for both methods [R#5].** Inside the verb's write transaction, re-read:
- the phone's `proof` mode;
- its `approvals_scope`;
- the project's passkey-required policy;
- this act's eligibility.

Consequences:
- A `device` challenge fails after passkeys are turned on.
- A passkey assertion or lease fails once the scope is `none`.
- Any change to mode, scope or window ends the phone's leases and **deletes its outstanding challenge rows**.
- A `passkey.policy` challenge is bound to the exact `{proof, scope, minutes}` requested.

**Projects that require passkeys [R#3].** `passkey_approval_policy.required` (workspace or per project; `passkey-gate.ts:401-430`) stays, and also refuses `device` proofs: "This project needs a passkey for approvals. Turn on passkey approvals on this iPhone." Only the workspace **window** fallback is deleted.

**The per-phone scope.** A new `approvals_scope` column on `phone_approval_policy`:
- **`all` — the default for every new phone (Alex's choice).** Everything a passkey could approve, **including releases, land, publish-accept and protected work**.
- **`routine`:** a new predicate, `phoneRoutineEligible(store, taskId, verb)`, evaluated **inside consumption** [F#3]. It needs `approvalWindowCovers`/`acceptWindowCovers` to hold, **and** it explicitly excludes anything release- or deploy-shaped. Those window predicates alone check only `releaseTerms` (`scope.ts:1719`, `assignment.ts:680`), so the predicate also refuses `candidate` scopes, `releaseCheck` scopes, `deployGateScope` (`scope.ts:2083`) and `releaseCheckScope` (`:2094`). It also refuses protected work, land, ship, publish-accept and resume. A regression table covers each scope shape.
- **`none`:** no approvals and none of the window-gated acts.
- Scope governs **approval authority only**. Viewing, chat, undoable cards and remote browser control (ADR 0007, `companion/browser.ts:54, 155`) keep their own rules. Settings says "What this iPhone can approve".

**Defaults and changes:**

| Change | Who and what proof |
| --- | --- |
| New phone | `proof = device`, `scope = all`. The phone's last pairing screen and the Mac's "New phone paired" notice both show it, each with "Change" |
| Turn passkey **on** (tightening) | One step: on the phone ("Ask for Face ID on approvals", offered at the end of pairing and in Settings), or "Require a passkey" on the phone's row on the Mac. Account passkeys survive re-pairing, so for an account that already has one this is a switch, not a new registration |
| Turn passkey **off** (loosening) | A live passkey on the phone, or the Mac password typed now; only for one's own phone, by an approver |
| Narrow scope | Any approver, for their own phone, with no proof |
| Widen scope | Loosening rule. A device signature is **not** enough, because a thief could widen; it needs the Mac password or a live passkey |
| **How policy changes are authorised [F#6]** | `passkey.policy` keeps its own proof path (`actions.ts:880-895`) and does **not** follow the phone's approval mode:<br>- **A loosening** (passkey off, scope widened, window lengthened) needs a **live passkey assertion** or the **Mac password typed now**, bound to the exact target `{proof, scope, minutes}` and checked inside the transaction that writes it. A `device` signature is never accepted for it, and scope `none` never blocks it, because policy changes are not approvals.<br>- **A tightening** needs no proof. |
| Window (0 / 15 / 60 / 480) | Only when `proof = passkey`. Unchanged |

**Alex's re-paired dev phones.** Re-pairing makes them new phones, so they come back as `device`/`all`. Today they are passkey phones.
- This loosening is not silent: the "Pair again" screen says "Approvals will be tap to approve; you can turn Face ID back on in one tap", and the post-pair screen shows the setting.
- The account's passkeys are untouched, so switching back is one tap.

**Where the code assumes "a phone approval is a passkey":**

| Place | Change |
| --- | --- |
| `person-proof.ts:17` `OTHER_PERSON_PROOFS` → `approval-authority.ts:21,121,130`, `scope.ts` `sealOriginOf`/`personApprovalOf` (an unknown outcome counts as a machine, which blocks `liveReleaseOf` `scope.ts:2033`, deploy and protected counters) | Add `device`. It counts as a person **only** when written by the companion Gate 2 path from a `PairedDevicePrincipal` |
| `store.ts:3959` vote-overwrite list | Add `device` |
| `scope.ts:1527-1552, 1639-1656` method union, `passkeyProofDetail` (`webauthn.ts:206-230`), `scope.ts:1529` | `device` method + compact detail; refused where passkeys are required |
| `scope.ts:1716-1723` `approvalWindowCovers` | Unchanged; it also defines `routine` |
| `assignment.ts:713-752`; `actions.ts:733-738` | Accept `device` with the same challenge binding |
| `task-control.ts:192-195, 282-283, 306-340` `PHONE_RESUME_PASSKEY` | "Requires a phone proof": `device` or `passkey` |
| `local-landing.ts:72-74, 579-586, 687-710` | `LandAuthority.kind:"device"` |
| `pull-request-flow.ts:421-500` ship (off in production) | Stays passkey-only; noted in ADR 0008 |
| `lead-doors.ts:934-936` `settleProvedCard` | `proved: method`; words "Confirm this on your iPhone first" |
| `work.ts:125-128, 426, 488`; `lead-doors.ts:815-821` | The device-mode check above, in the act's own transaction |
| `actions.ts:536-538` `no_passkey` | Only when `proof = passkey`; otherwise mint a `device` challenge |
| `task-projection.ts:246-256` `approvalProofWords` | "Approved on *Sam's iPhone*" / "with a passkey" |
| `settings-pages-view.tsx:3413, 3641, 3768-3847`; `settings-proofs.ts:161-166`; `phoneApprovalWords` | Per-phone "Approvals: tap · everything" or "passkey · 1 hour" |

**Releases and "a model never approves."**
- One-tap release approval stays browser-only, and auto-approve stays plane-only.
- A phone approves a release only through `task.approve`. In `device` mode that needs a device signature and `scope = all`, which is the default.
- `personProof` (`scope.ts:1559-1561`) and `machineActing` (`chat-actions.ts:2149`) still hold:
  - a `device` proof proves **possession of the phone's key** [F#9]. The tap that makes the app sign is enforced by the honest app, not by the server. Code running inside a compromised app, or anything with access to that Keychain item while the phone is unlocked, could sign without a tap. A passkey (user verification) is what proves a person; that is why it stays one step away. The key never leaves the phone;
  - chat and lead routes never reach Gate 2 verbs (ADR 0006 unchanged).

**What this lets us simplify** (the opt-in path is kept):
- **Runtime, in device mode:** no leases, so leave-lock and renew do nothing. On iOS, lock debt and `.passkey(minutes)` unlock are skipped.
- **Deleted:**
  - the workspace **window** fallback (`passkeyApprovalWindowMinutes`, `setPasskeyApprovalWindowMinutes`, the workspace branch of `phoneApprovalPolicyOf`, `passkey-gate.ts:432-471`; the operator's window setting, `settings-proofs.ts:166`). Every new phone gets its own row at pairing;
  - `passkey.unlock` as an app-lock method (`actions.ts:650-656, 690-708`; iOS `.passkey(minutes)`). This is optional. In passkey mode the window then opens at the first approval's passkey;
  - the pairing page's waiting-for-passkey step (`openPasskeySetupForPairedPhone`, the `lastStepWait` script).
- **Kept:** `webauthn.ts`, check/consume, leases, the window policy, enrollment, `passkeyRequiredForApprovals`.

**App lock.** `AppLockPolicy` becomes `.none` or `.deviceOwner` ("Ask for Face ID when Toolroll opens"). It is offered at the end of pairing and in Settings, **off by default**. When on, it covers viewing and approving on the phone.

### 2.10 CLI and settings UI

- **`toolroll phone pair`** (headless, works over SSH):
  1. Prompts for the Toolroll password (no echo; the same `proveAccountNow` rule) and asks the running console through the CLI's local API.
  2. Prints the QR (`src/qr.ts`) and the link.
  3. Waits, then prints "New phone paired: *Sam's iPhone* · approvals: tap · everything", or "Expired" / "Stopped".
  - Ctrl-C revokes the code.
- **`toolroll phone list` / `toolroll phone remove <name>`:** a small extra over the same API.
- **Settings → Phone:**
  - "Pair an iPhone" (password) shows the QR, "Show link", Stop, and the 5-minute countdown, then "New phone paired" with Remove.
  - The connection card: "On this Wi-Fi: 192.168.1.20 · On Tailscale: 100.101.2.3 · Port 4199", with a warning when there is no private address.
  - "Connect from anywhere (relay)" is an optional switch further down.
  - Phone rows show: name, paired/last seen, **Connection** (Direct · Relay enrolled), **Approvals**, Rename, Remove.
  - Retired `migration` rows read "Pair again: Toolroll changed how phones connect" (the words change from "Signed out by a Toolroll update").
- **Mac app (`mac/`):** a "Pair the Toolroll iPhone app…" menu entry opens Settings → Phone in the workbench. The existing "Pair Phone (QR)…" is renamed "Pair Phone for Telegram / Slack / Discord…".

---

## 3. What gets deleted or simplified (one release)

Line counts are today's.

**Mac (TypeScript, excluding tests)**

| Item | Removed | Added |
| --- | --- | --- |
| `daemon.ts` Noise pairing ceremony (`Pairing` machine, `handlePairingMsg1`, `handlePairingFrame`, `onPairReady`, `onPairDone`, `sendPairingError`, contested rules, `confirmPairing` PSK delivery, pending activation in hello, the `pair` peer states and `pairProof`) | ≈ 580 | `pairing-invites.ts` ≈ 150 |
| `noise.ts` `buildPairingPrologue`, `deriveConfirmationCode`, `deriveDevicePsk` | ≈ 45 | — |
| `store.ts` pending rows and their sweep | ≈ 90 | ≈ 15 |
| `direct-server.ts` (plain `ws`, `/v1/health`) | 213 | `PhoneListener` ≈ 320 (TLS admission, multiple binds, reconciliation, shared lifecycle) |
| `paths.ts` direct `ws://` grammar | ≈ 50 | candidates ≈ 25 |
| `service.ts` pair tokens, confirm-time admission and its compensation | ≈ 60 | enrol-time admit ≈ 25 |
| Relay `pair` role (`relay-core.ts`, `relay-auth.ts`, Worker, reference relay) | ≈ 140 | — |
| Gate 2 window fallback, operator window setting | ≈ 90 | — |
| `passkey.unlock` (optional) | ≈ 40 | — |
| Pairing page: SAS view, confirm handler, passkey wait script | ≈ 120 | notice + Remove + audit ≈ 60 |
| Engine split (`authenticated`/`codec`/`transport`) | — | ≈ 60 |
| `tls-identity.ts` | — | ≈ 150 |
| Device proof (verify, `phone_device_proofs`, consume-time re-reads, scope) | — | ≈ 150 |
| `device.relay.enroll` | — | ≈ 70 |
| Schema v19x (rebuild, new columns, scope, retire rows) | — | ≈ 80 |
| `toolroll phone pair` / list / remove | — | ≈ 120 |
| Claim transaction + recovery receipts, durable notice table and UI, removal audit on every path, relay re-approval kept | — | ≈ 170 |
| `phoneRoutineEligible`, policy-proof path | — | ≈ 60 |
| **Total** | **≈ 1,430** | **≈ 1,455** |

**Net TypeScript ≈ −150 to +150 lines.** The table nets out at about +25. Cuts it doesn't list (the passkey-setup API in `phone-engine-api.ts`, the pairing parts of `service.ts`) pull it below zero; review-2 contracts that turn out larger push it above.
- Tests shrink as well: the Noise-pairing parts of `daemon.test.ts`, `gate1-security.test.ts`, the relay conformance pair cases, and the SAS tests go. The new listener, invite, proof and attack tests come in at roughly equal size.

**Phone (Swift, excluding tests)**

| Item | Removed | Added |
| --- | --- | --- |
| `pair(qr:…)`, `PairingLink`, pairing derivations | ≈ 260 | — |
| `PairingQRPayload` v2 (`CompanionModels.swift:89-154`; `PairedWorkspaceRecord` stays) | ≈ 66 | `CompanionJoinLink` ≈ 80 |
| `firstHealthyDirect`, `URLSessionHealthProbe`, the direct Noise attempt, `directSocketURL`, path classification | ≈ 300 | `PinnedTransport` ≈ 250 |
| SAS progress UI, pairing gate pieces | ≈ 80 | `JoinRunner` with provisional records ≈ 200 |
| Bonjour TXT match | ≈ 45 | — |
| Noise reader/writer coupling | — | `FrameChannel` ≈ 80 |
| Keychain Noise slots as required | ≈ 60 | `CompanionTLSIdentity` ≈ 200 |
| Legacy-record handling | — | "Pair again" screen + layout v3 ≈ 60 |
| Approvals | `.passkey(minutes)` unlock ≈ 60 (optional) | Device signing + scope picker ≈ 90 |
| Relay enrolment | — | ≈ 60 |
| **Total** | **≈ 880** | **≈ 1,060** (adds ≈ 40 for the saved code and pin-continuity check) |

**Net Swift ≈ +100 to +250 lines.** The old pairing and dial code goes; TLS identity, `FrameChannel`, the transport and the recovery code come in, at a little more. **Re-estimate after P0.**

**The headline.** The code doesn't shrink much overall; the gain is in **simplicity**. One direct transport instead of two, a pairing that is one POST instead of a seven-step state machine on three tiers, and a relay with one client role. Noise stays, but only for the relay. The cuts are:
- the pairing ceremony on all three tiers (engine, app, relay);
- the dual-path dial;
- the health probe;
- the SAS;
- the relay `pair` role;
- the window fallback.

---

## 4. iOS changes

1. **`PinnedTransport`** (`CompanionPinnedTransport.swift`). Network.framework `NWConnection` with `NWProtocolTLS.Options`:
   - TLS 1.3 minimum and maximum;
   - `sec_protocol_options_set_local_identity(sec_identity_create(identity))`;
   - `sec_protocol_options_set_verify_block`, which pins the leaf SPKI and never evaluates trust;
   - resumption off (`sec_protocol_options_set_tls_resumption_enabled(false)`);
   - `NWProtocolWebSocket.Options` with `autoReplyPing`.
   - It conforms to `CompanionSocket`. The reader and writer, which decrypt through Noise today (`CompanionRelayClient.swift:1124`), move behind a **`FrameChannel`** protocol: `NoiseFrameChannel` for the relay and `PlainFrameChannel` for TLS [R#13].
   - The preflight is a pinned HTTP/1.1 request over a raw `NWConnection`.
   - **ATS:** it does not apply to Network.framework (Apple's documentation, confirmed by review 1), so the standard path needs **no `NSAllowsArbitraryLoads`**.
     - **P0 spike:** prove it on a real iPhone, at a Tailscale `100.x` address and at a LAN address.
     - **Fallback if the spike fails:** `URLSessionWebSocketTask` with delegate pinning, plus `NSAllowsArbitraryLoads = true` (and no `NSAllowsLocalNetworking`, which iOS lets override it). Infinitary hit this as INF-1903.
     - **App Review justification for the fallback:** "The app connects only to the user's own Mac, at a private-network address the user pairs by scanning a QR code: Wi-Fi, or the user's Tailscale address in 100.64.0.0/10. Each connection is TLS 1.3 with mutual authentication. The app trusts only the Mac's public key pinned at pairing (SHA-256 SPKI) and presents its own device key, so no certificate authority applies. ATS's local-network exception does not cover Tailscale addresses, and no narrower key can name a user's own Tailscale address. The optional relay uses standard HTTPS with system trust."
   - The relay keeps `URLSessionWebSocketTask` on `wss://`.
2. **`CompanionTLSIdentity`.** Per-Mac key and certificate in the Keychain (§2.2).
3. **The join.**
   - `CompanionJoinLink`, driven by a fixture shared with TypeScript.
   - `JoinRunner`: provisional record → key → parallel preflight → claim → promote → connect.
     - A wrong pin aborts before the code is sent.
     - Retries go only to the same address with the same key.
     - A late answer from an older join never lands (`CompanionPairingGate`).
   - UI: `WelcomePairingView` keeps Scan, Paste and Nearby. The progress view loses its SAS. A last screen reads "Approvals on this iPhone: tap to approve · Everything", with optional [Ask for Face ID on approvals] and [Ask for Face ID when Toolroll opens].
   - A URL-opened link goes through a confirmation sheet first.
4. **Records.** `macs.json` moves to v3. `PairedWorkspaceRecord` gains `tlsPin`, `addresses`, `relay?` and `approvals {proof, scope}` (a read-only copy from hello). `CompanionMacPin` gains `tlsPin`.
   - **A v2 record** (no `tlsPin`) is kept only as a placeholder: its name, and its machineId for replacement. It shows **"Toolroll changed how your iPhone connects. Pair again"**, with one button to the scanner.
   - Its legacy Keychain items are deleted when the new pairing for that machineId is promoted, or when the person forgets it.
   - The app never dials a v2 record.
5. **Dial.** All addresses in parallel with `PinnedTransport`, Tailscale with a 250 ms head start. Then a 1.5 s Nearby browse when on Wi-Fi. Then the relay, if enrolled.
   - Hello refreshes the saved addresses.
   - `CompanionConnectionPolicy` gains `tlsPinMismatch` ("not my Mac here": try the next address, never save it) and the `migration` refusal, which means "Pair again".
6. **Relay enrolment** after hello lists `relay.available` (§2.8).
7. **Approvals.**
   - `ApprovalRunner.submit` signs the opaque challenge in device mode, and the sheet's button reads "Approve".
   - The window choices show only in passkey mode.
   - A "What this iPhone can approve" picker; widening asks for the Mac password.
   - Lock debt is skipped in device mode.
8. **Changed call sites [R#13]:**
   - `CompanionPairingKeys` becomes `{tlsIdentity, relay?}`;
   - `CompanionPairingStore.add`/`promoteJoin` (`CompanionMacs.swift:325`);
   - `AppState`'s foreground, background and quiet connects (`AppState.swift:2017`);
   - per-prefix Keychain cleanup on removal;
   - per-Mac idempotency storage;
   - the reconnect generation and `dialEpoch` fences over both channels.
9. **Info.plist.** No change if P0 passes. `NSLocalNetworkUsageDescription` becomes "Toolroll connects straight to your Mac on your Wi-Fi or Tailscale."
10. **Multi-Mac.** Unchanged: one `MacSession` per Mac, ≤ 8 Macs. Each Mac has its own TLS key, relay keys and approvals copy.

---

## 5. Existing phones

The only paired phones are Alex's dev installs, so there is no in-place migration.

- **On the Mac.** The schema migration v19x retires every live and pending `companion_paired_device` row with the existing reason `migration`.
  - It drops those rows' `phone_approval_policy` rows.
  - The next relay full-set PUT admits nobody.
  - Settings → Phone lists those rows as "Pair again: Toolroll changed how phones connect" for 30 days (the tombstone period), then they go.
  - Account passkeys are untouched.
- **On the phone.** The new app reads `macs.json` v2 as placeholders (§4.4). Each shows the "Pair again" screen with one button.
  - Re-pairing replaces the placeholder by machineId and deletes its old Keychain items.
- **An old app** against the new Mac can't connect: the plain `ws://` route is gone. It shows "Can't reach your Mac", and the fix is installing the new build. Only dev installs exist.
- **Rollback.** Toolroll doesn't run an older Mac build on a newer database (`store.ts:1726`, `schema.ts:113`). This release follows that rule. A rollback means restoring a pre-migration backup, which runs `retireCompanionOnRestore` (ADR 0001), or a forward fix. Either way phones re-pair, as with any restore today.

---

## 6. Threat model

| # | Threat | Today | After | Verdict |
| --- | --- | --- | --- | --- |
| 1 | Eavesdropper on the Wi-Fi or tailnet | Noise AEAD over plain `ws://` | TLS 1.3 AEAD, ECDHE, no 0-RTT | Equal |
| 2 | Something else answers at the Mac's address | Phone checks the Mac's Noise static | Pin checked **before** any HTTP byte. At pairing, a wrong pin ends the join and the code is never sent | Equal |
| 3 | An impostor phone | Noise static + PSK | CertificateVerify by a key whose pin is on a live row | Equal |
| 4 | Replay of a captured handshake | 15-min msg-1 cache | Fresh TLS randoms; no 0-RTT; **resumed sessions destroyed before HTTP** | Equal |
| 5 | Resumption used to skip client authentication | n/a | No tickets or cache; `isSessionReused` check; P0 proof; attacks test | Met |
| 6 | A web page in a browser (CSRF, DNS rebinding) | Origin refused; Noise needed | `Origin` → 403 everywhere; browsers never trust the key; no CORS | Equal |
| 7 | Exposure beyond private networks | Wildcard bind; **any `100.64/10` peer on any interface** | Per-address binds; `100.64/10` only on the Tailscale-bound socket (destination policy); no listener without phones or an invite | **Stronger** |
| 8 | Fingerprinting on a network the Mac joins | `/v1/health` machineId; Bonjour TXT `m` | A certificate with `CN=Toolroll` (its pin is a stable id); Bonjour has no id and advertises only while needed | Slightly stronger |
| 9 | Resource exhaustion | Caps, rates, deadlines | The same; a TLS handshake costs about the same | Equal |
| 10 | **A leaked QR or link** (screen share, shoulder-surfing, a photo, a paste) | 5 min, single use, password to mint, **plus the SAS**: a stranger who scanned first was caught when the codes didn't match | **No SAS (Alex's choice).** What remains: the code works **once for 5 minutes**; it is shown **only by Toolroll on the Mac** (the password-gated Settings answer or the terminal), never sent elsewhere and with no copy button; it works **only from the same Wi-Fi or tailnet**; **Stop** revokes it; a stranger who uses it first makes the real phone get `used`; the Mac shows **"New phone paired: <name>" with Remove** to every approver and writes `phone.paired` to the audit ledger. **The remaining risk:** someone on the same private network who sees the code within 5 minutes and uses it first gets a paired phone whose default scope is **Everything, releases included**, until someone notices the notice and removes it | **Weaker than today, accepted by Alex.** Turning passkey on for the phone, or narrowing scope, limits what such a phone can approve once noticed |
| 11 | A page or document opens `toolroll://join` | QR only | The link is a proposal: the phone asks "Join the Mac at …?" first | Met |
| 12 | Guessing a code | 256-bit PSK | 256-bit code, kept as a hash | Equal |
| 13 | Flooding the pairing POST | n/a | Per-address rates, 4 KiB body, 401 without a code, one claim per code | Met |
| 14 | The Mac's keys read from a backup | Noise static + relay key + PSKs | TLS key + Noise static + relay key; PSKs only for relay-enrolled phones; restore deletes all | Equal |
| 15 | Phone keys extracted | Keychain ThisDeviceOnly | The same | Equal |
| 16 | The relay operator, or a compromised relay | Noise E2E; the relay sees metadata **and pairings** | Noise E2E unchanged; **the relay never sees a pairing**; enrolment travels over pinned TLS | **Stronger** |
| 17 | **Someone holds the unlocked phone** | A passkey (Face ID) for each approval, or within a chosen window | **Anyone holding the unlocked phone can approve whatever its scope allows. The default `all` includes releases, land, publish-accept and protected work.**<br>Mitigations: the opt-in Face ID app lock; scope `routine`/`none`; turning passkey on; Remove (and a password change retires every phone); every approval names the phone in its proof row and in `phone_device_proofs`.<br>A thief **can't loosen** it: widening scope or turning passkey off needs the Mac password or a live passkey | **Weaker by Alex's choice**; the opt-ins restore today's level |
| 18 | A prompt-injected lead or agent tries to approve | Chat never reaches Gate 2 | The same. A `device` proof needs the phone's Keychain key, held only by the app; `device` counts as a person only from the companion Gate 2 path. The server sees **key possession**, and the tap is the app's to enforce [F#9] | Equal for the lead and agents on the Mac |
| 19 | An agent on the Mac forges a proof row | Agent fence | The same | Equal |
| 20 | A removed or stale phone | Authenticated `refused`; 4403 | Authenticated 403 on upgrade; 4403 on live loss (the sweep keeps running for TLS peers [R#12]) | Equal |
| 21 | A device signature replayed onto another act | n/a | Domain-separated signature over an opaque challenge, with the binding kept server-side and consumed once | Met |
| 22 | Another macOS user on the Mac | Loopback with Noise | Loopback gets no shortcut: the same TLS and a paired key | Equal |
| 23 | A proof or lease outlives a tightening | n/a | Re-read inside the verb's transaction; challenges and leases cleared on change | Met [R#5] |
| 24 | A device-mode phone on a project that requires passkeys | Chat refused there | `device` proofs refused there too | Equal [R#3] |
| 25 | Relay enrolment from the wrong transport, or for another device | n/a | Trusted `ctx.transport`; device taken from the principal; transactional rechecks; same keys idempotent, different keys refused | Met [R#8] |
| 26 | A lost reply mid-pairing strands a phone | Pending rows + saved keys | Provisional record, idempotent claim, `GET /v2/pair` | Met [R#10] |
| 27 | A rogue pairing goes unnoticed | The SAS made it impossible without the owner's click | The "New phone paired" notice to every approver until dismissed, the Settings row, the audit entry, and the real phone's `used` error | Weaker (detect-and-remove instead of prevent); see row 10 |
| 28 | **A substituted QR or link** (a forged link names an attacker's Mac: its own address, pin and code) | The QR came from the Mac's page, and the SAS on that page caught a phone joined elsewhere | **Accepted risk of the no-SAS decision** [F#9]. A phone that scans a forged code pairs with the attacker's Mac and would show that Mac's tasks and send it approvals. The "Join the Mac at …?" question for opened links is **not** independent authentication. Limits: codes are only ever shown by Toolroll on your own Mac; a link naming a Mac the phone already has must carry that Mac's saved pin (§2.6), so substitution only works on a **first** pairing; nothing from your real Mac reaches the attacker | Weaker than today, accepted |
| 29 | The pairing notice is lost or edited | n/a | Written in the claim transaction with the device row; any approver acknowledges or removes; `phone.paired` and `phone.removed` in the ledger on every path | Met [F#7] |

---

## 7. Test plan

**Unit, Mac:**
- **`tls-identity.test.ts`:** the DER certificate parses with `X509Certificate`; the pin fixture matches; an iOS-made certificate parses.
- **`phone-listener.test.ts`:**
  - **Admission matrix:** Origin 403, non-upgrade 426, other path 404, no certificate or unknown pin 401 (same body), retired pin 403 with its reason (including `migration`), TLS 1.2 client, RSA and P-384 client keys.
  - **Resumption:** a **real** resumption attempt is refused or destroyed, and a spy proves no HTTP was parsed.
  - **Addresses:** a non-private peer is dropped; a `100.64/10` peer on a LAN-bound socket is dropped.
  - **Deadlines:** a ClientHello split across writes still works; a silent socket dies at 5 s; a slow handshake plus slow headers share that deadline.
  - **Binding:** a partial bind failure leaves the address unadvertised; removing an address closes only its sockets; budgets are shared.
  - **Lifecycle:** an invite starts the listener; Stop or expiry with no rows stops it; Bonjour advertises only while needed.
- **`pairing-invites.test.ts`:**
  - single use; expires at 5 minutes; Stop, a new invite, phone access off and a restart each revoke;
  - same-pin re-POST returns the same 201; another pin gets 410 `used`; an earlier-paired pin gets 409; the cap is rechecked at claim;
  - `GET /v2/pair` statuses;
  - the "New phone paired" notice and the `phone.paired` ledger entry (no code in it); Remove writes `phone.removed`;
  - log capture: no line contains the code or link.
  - **Claim transaction [F#1]:** in each case below the claim is refused and nothing is written.
    - The minter's password changes mid-invite (and the invite ends).
    - The minter loses the approver role.
    - The account generation or the recovery generation changes.
    - Phone access goes off.
    - A crash injected between the device insert and the notice: rollback leaves no row.
  - **Recovery [F#5]:** claim → Remove → re-POST gives 410 `removed` and no reactivation; claim → expiry → `GET` gives `paired` with the `deviceId`; a retry never resets the policy or writes a second notice or ledger entry.
  - **Notice [F#7]:** shown to every approver; acknowledged by any approver; Remove from the notice by a non-owner approver works; `phone.removed` on every removal path.
- **Engine parity:** the `gate1-security`, `gate2-passkey`, `gate2-resume`, `phone-approvals`, `chat-cards`, `daemon-leave-lock` and `wave2` suites run over **both a TLS link and a relay Noise link**.
- **Engine lifecycle [R#12]:** over TLS, the sweep still refuses lost standing (4403), expires assembly, times out paced responses and cleans up stalled watches. `emit` works. A passkey phone's lease survives a TLS→relay switch within the grace. A device-mode phone arms no leave-lock.
- **`relay-enroll.test.ts`:**
  - enrol over TLS admits on the reference relay, and a relay Noise session then works;
  - a lost reply plus a retry gets the same PSK; different keys are refused; enrol over the relay is refused; enrol racing a Remove commits nothing;
  - off and on again re-admits; rows without keys are never in the PUT;
  - **a changed `TOOLROLL_RELAY_URL` admits nobody** until the new relay is approved in Settings [F#2];
  - the relay refuses the `pair` role.
- **`device-proof.test.ts`:**
  - a signature from the fixture key verifies, and the Swift fixture verifies too;
  - refused: wrong challenge, a second use, another phone's key, no SPKI, no domain prefix;
  - consumption-time re-reads (mode change, scope `none` against a passkey lease, challenges deleted on change, an exact-value policy challenge);
  - passkey-required projects refuse `device`;
  - the scope table for the three Gate 1 acts;
  - the ledger round-trip at production lengths under 300 characters;
  - `routine` refuses releases, protected work, land and publish-accept, **plus `candidate`-only, `releaseCheck`, `deployGateScope` and `releaseCheckScope` shapes** (a regression table) [F#3];
  - **policy changes [F#6]:** a loosening with a device signature is refused; a loosening from a scope-`none` phone with a live passkey works; a password-backed loosening is bound to its exact values;
  - `personApprovalOf` accepts `device`, so a phone-approved release reaches `liveReleaseOf`.
- **`phone-approvals.test.ts`:**
  - a new phone is `device`/`all`;
  - device→passkey is free; passkey→device needs a live passkey or the Mac password;
  - widening from the phone in device mode is refused, and works with the Mac password;
  - the window fallback is gone; `passkeyRequiredForApprovals` still refuses chat.
- **Migration v19x:** every row is retired as `migration`; policy rows are dropped; Noise columns are nullable; the relay PUT is empty; account passkeys are untouched.
- **`settings-phone*.test.ts`:** QR, "Show link", Stop and countdown; "New phone paired" with Remove; the `migration` words; the approvals column; the relay switch; no link on GET; no-store.
- **CLI:** `toolroll phone pair` prints the QR and link, prints the paired line, and Ctrl-C revokes.

**Attacks suite (`test/attacks/`), new files:**
- `phone-tls-impostor-mac.test.ts`: an impostor server at the link's address; the pairing code is never written to the wire.
- `phone-tls-resumption.test.ts`: resume with a stolen session to skip the client certificate. Refused.
- `phone-pair-leaked-code.test.ts`: phone B spends the code first. A gets `used`. The Mac shows "New phone paired: B" to every approver and in the ledger. Remove cuts B off at once (its live session closes 4403).
- `phone-pair-revoked-code.test.ts`: a code that was Stopped, superseded or expired, or seen before a restart, never pairs.
- `phone-pair-off-network.test.ts`: a claim from a non-private peer never reaches the handler. The relay has no pair route.
- `phone-pair-browser.test.ts`: `Origin` on `/v2/pair` and `/v2/connect` → 403, and no claim.
- `phone-cgnat-peer.test.ts`: a `100.64/10` peer on the LAN socket is dropped before TLS.
- `phone-device-proof-forgery.test.ts`: another phone's key, a replay, a different challenge, a `routine` phone signing a release. All refused.
- `phone-model-cannot-approve.test.ts`: chat, cards and canvas can never produce a `device` or `passkey` proof.
- `phone-enroll-wrong-transport.test.ts`: relay enrol over Noise; params naming another device are ignored.
- `phone-scope-widen-from-phone.test.ts`: a stolen unlocked phone can't widen its scope or turn passkey off.
- `phone-pair-stale-authority.test.ts`: an invite minted before the minter's password change or role loss never pairs [F#1].
- `phone-relay-url-swap.test.ts`: pointing `TOOLROLL_RELAY_URL` at another relay sends it no device set before approval [F#2].

**Unit, iOS:**
- **`CompanionTLSIdentityTests`:** Keychain attributes; reissue for an existing key; the pin fixture (SPKI header, length and prefix checks).
- **`CompanionJoinLinkTests`** (shared fixture).
- **`JoinRunnerTests`** against `FakeMacTLS` (an `NWListener` with a TLS identity): wrong pin → no POST on the wire; Tailscale preferred; timeout → `GET` → same-address re-POST; a late older join doesn't land.
- **`JoinRecoveryTests`:**
  - killed before the POST reached the Mac → re-POST with the saved code;
  - killed after the claim → resumes;
  - a failed promote keeps the provisional record;
  - a definite refusal deletes the record and the saved code;
  - the saved code is deleted after 5 minutes [F#4].
- **`PinContinuityTests`:** a same-machineId, different-pin link for an established Mac is refused before preflight; a v2 placeholder is replaced [F#8].
- **`PinnedTransportTests`:** TLS 1.3 only, identity shown, no resumption, pin mismatch.
- **`CompanionMacsTests`:** v2 → v3 placeholders; `promoteJoin` atomic and replacing by machineId with old Keychain items deleted; `CompanionMacPin` enforces `tlsPin`.
- **`ApprovalSigningTests`:** the opaque-challenge signature fixture; lock debt skipped in device mode.

**XCUITest journeys** (seeded Macs; `--pair-link` replaces `--pair-payload`):
- `test01PairByLinkTapToApprove`: pair; `MacConsole` sees "New phone paired" and the ledger entry; approve a plan with a tap; the proof says `device`.
- `test02TurnOnPasskeyApprovals`: soft passkey; then the window; turning it off needs the Mac password.
- `test03ScopeRoutineRefusesRelease`.
- `test04PairAgainFromOldRecord`: a seeded v2 record → the "Pair again" screen → re-pair by link → the old Keychain items are gone.
- `test13PairASecondMac`, `test16RemoveOneMac` (over TLS).
- `test21RelayOnlyReach`: enrol in the relay on loopback, stop TLS, reach through the reference relay.
- `test22RemovedPhoneOverTLS`.
- `IPadJourneyUITests.test01PairInLandscapeWithIPadWords`, by link.

**On a device (manual, recorded in the PR):** the P0 scenarios at a LAN address and a Tailscale `100.x` address with no ATS exception, including the Local Network prompt.

Each fix round runs only the affected suites (the targeted-test-runs rule). The full suite runs once, in GitHub CI and the release check.

---

## 8. Phasing

**One branch, `phone-direct-tls`, one release, one CI at the end.**
- Each phase lands with its own unit and attacks tests.
- Effort is in agent-days.

| Phase | Commits | Effort |
| --- | --- | --- |
| **P0** Spikes + ADR | (a) Network.framework mTLS, pin, `sec_identity` from the Keychain and WebSocket on an iPhone, to LAN and Tailscale, with no ATS exception.<br>(b) Node TLS 1.3 on the shipped Node/OpenSSL: a real resumption attempt, the `isSessionReused` placement, CertificateVerify with a self-signed client.<br>(c) **ADR 0008** "Pinned TLS direct connection; QR pairing; device-key approvals, passkey opt-in": supersedes ADR 0005's "Considered options" line, amends ADR 0003/0006, records the persisted proof schema.<br>(d) Re-estimate. | 1.5 |
| **P1** Identity + schema | `tls-identity.ts` and fixtures. Migration v19x: TLS columns; device-row rebuild (Noise columns nullable, `tls_spki`/`tls_pin`); `phone_approval_policy.proof`/`approvals_scope`; `phone_device_proofs`; retire every row as `migration`; restore coverage. Null-aware readers. | 1.5 |
| **P2** Listener + engine | `PhoneListener` (binds, reconcile, budgets, deadline, admission). Engine `authenticated`/`codec`/`transport` split; `openVerifiedPeer`; leave-lock by mode. **Delete** `direct-server.ts`'s plain route, `/v1/health`, the `ws://` path grammar and the engine's `pair` role. Parity harness. | 3 |
| **P3** Pairing (claim transaction [F#1/F#5], durable notice + any-approver Remove + audit on every removal path [F#7]) | `pairing-invites.ts`; `/v2/pair`; the link builder; revoke paths; "New phone paired" notice, Remove and `phone.paired`/`phone.removed` audit; Settings → Phone page; Bonjour gating and TXT. **Delete** the Noise pairing ceremony, pending rows, SAS, `confirmPairing` and pair tokens. **Delete** the relay `pair` role in `relay-core`, `relay-auth`, the Worker, the reference relay and `PROTOCOL.md`. | 3.5 |
| **P4** Relay enrol | `device.relay.enroll` (TLS-only, transactional, idempotent PSK), admission through the existing path, relay off/on, and a URL change kept behind operator re-approval [F#2]. | 1.5 |
| **P5** iOS transport + join | `PinnedTransport`, `FrameChannel`, `CompanionTLSIdentity`, `CompanionJoinLink`, `JoinRunner` with provisional records and the saved code [F#4], pin continuity for known Macs [F#8], UI, layout v3 with "Pair again" placeholders, dial order, relay enrol, the §4.8 call sites. **Delete** `pair(qr:)`, `PairingLink`, the QR v2 payload, the health probe, the direct Noise attempt and the SAS UI. | 6 |
| **P6** Approvals opt-in | Mac: `device` proof, `phone_device_proofs`, the person-proof whitelist, consumption-time re-reads for both methods, challenge and lease invalidation, the policy-proof path (live passkey or Mac password, never a device signature, not blocked by scope `none`) [F#6], `phoneRoutineEligible` with release and deploy exclusions [F#3], the passkey-required refusal, resume/land/accept/cards and the three Gate 1 acts, words and loosening rules, delete the window fallback, the optional `passkey.unlock` cut.<br>iOS: signing, scope picker, lock-debt skip, optional post-pair steps, app lock off by default. | 4.5 |
| **P7** Journeys + CLI + docs | XCUITest journeys; `toolroll phone pair`/list/remove; the Mac app menu entry; `docs/companion-app.md` (pairing, "How the phone reaches your Mac", approvals); relay deploy notes. | 1.5 |
| **Reviews** | At most 2 Codex rounds on the code, plus fixes. | 1.5 |

**Total ≈ 24 agent-days**, a range of 21–30, re-estimated after P0 and the review-2 contracts.
- Revision 2 estimated about 30; the migration, legacy coexistence and P9 are gone. Review 2 added about 2.5 days: the claim transaction, the durable notice, recovery, policy-proof selection and the routine predicate.
- **Order:** P1 → P2 → P3 and P4 → P5's end-to-end work → P7. P6's Mac half can run beside P5 in a separate worktree; its iOS half follows P5's `FrameChannel`.
- **Release:** the relay redeploy ships with the release. No parallel builds while the release check runs.

---

## 9. Open questions

None remain from revision 2; Alex answered all four (top of the plan).

**Notes:**
- Secure Enclave keys for the phone identity are a later hardening, once `sec_identity` is shown to accept an SE-backed key for TLS client auth.
- The `passkey.unlock` cut (§2.9) is optional and easy to keep.
- Repeating the pairing POST from the same pin is a deliberate small change from Infinitary's "never repeat". It is safe because a code is bound to the first proven pin.
- With the SAS gone, the leaked-QR and substituted-QR risks (threat rows 10, 27 and 28) rest on: the code being shown only on the Mac and never copied, 5 minutes, private network only, Stop, pin continuity for known Macs, and the durable "New phone paired" notice.

**Review history.**
- **Review 1** (revision 1): NO-GO, 15 findings, answered in revision 2 [R#n].
- **Review 2** (revision 3, the final one): NO-GO, 9 findings, all within Alex's four decisions, all folded in above [F#n]:
  1. Claim-time authority recheck.
  2. Relay URL change keeps re-approval.
  3. Explicit release and deploy exclusions for `routine`.
  4. The provisional record keeps the code; the `GET` payload is defined.
  5. Recovery versus new-claim semantics.
  6. Policy-proof selection.
  7. A durable notice, any-approver Remove and full removal audit.
  8. Pin continuity for known Macs.
  9. Honest wording on key possession, plus QR substitution as an accepted risk.
  
  Review 2 also confirmed that the TLS design, the resumption placement, the authenticated-peer split, the iOS approach (Network.framework, no ATS) and the revision-2 fixes all hold. It judged the estimates optimistic; they were raised. No third review was run (the review budget). The P0 spikes and a code review on the implementation are the next checks.
