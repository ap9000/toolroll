# Move a Direct Chat between Macs

Design and acceptance targets. See [the user guide](../companion-app.md#move-a-direct-chat-between-macs) for implemented behavior. The desktop client currently drives delivery using the stored source snapshot and a receipt on the destination thread. The user retries from the original chat after an interruption. Background delivery, an expiring destination reservation, an account directory and comparative performance measurements remain future work.

## Pair once

In Settings → Devices, choose **Add Mac**. Open a short-lived, single-use pairing link from the receiving Mac on the sending Mac. Confirm the two Mac names, direction, permitted projects and whether the receiver may start the agent automatically. Store each installation’s identity in its own Keychain and pin the peer. Record the grant on the receiving Mac. Allow either Mac to disconnect and revoke it. A new installation or recovery requires pairing again.

Start with direct pairing over a private network. A later account directory could list machines and their routes for easier discovery. Signing in or finding a machine must never grant access by itself. Keep device names distinct from verified identities. A Mac with an existing remote workspace profile still needs this grant.

## Move once

1. In a chat choose **Move to Mac Studio**. A request in chat opens the same review. Show the receiving project, agent, changes and whether work will start. Identify unavailable Macs and explain what to fix before locking the source.
2. Have the receiving daemon check its current grant, project, base commit, agent and spending policy. Reserve one move ID bound to both installations, the exact project and the reviewed snapshot digest. Expire unused reservations. Reject a different snapshot under that ID.
3. **Move and continue** authorizes this snapshot from the active local owner session. Recheck the source and save its immutable transfer in the same transition that makes the original read-only. Persist the outbound delivery job so quitting the UI cannot lose the transfer.
4. The sending daemon delivers to the receiving daemon. Recheck the grant at import and launch. Use the existing isolated Git restore, history import and idempotent continuation. Preserve the original project checkout and keep secrets, approvals and provider sessions local.
5. Record the destination thread and launch outcome durably. Show **Moved to Mac Studio** and **Open chat** only after receipt. A lost response retries the same move ID. A failed launch opens the restored chat with a clear recovery action. An uncertain delivery never automatically unlocks the original.

## Reuse Toolroll’s transport

Use the companion direct listener and encrypted protocol. Prefer LAN or Tailscale. If enabled, use the existing relay on network failure only. Never fall back after an identity mismatch, revocation or refusal. Both Macs must be running. The relay does not queue offline content. Keep pending transfers on the sending Mac.

Introduce a separately authenticated Mac peer with a narrow set of operations for importing and following up on the chats it transferred. Enforce the peer type and project grant at the receiver from trusted records. Keep phone passkey requirements and desktop cookie checks unchanged. Desktop connection profiles, device labels, route advertisements and client feature flags confer no new rights. Existing confirmation rules still apply to later actions.

Reuse src/agent-thread/chat-move.ts and DirectChatHost. Factor the transport-independent checks out of src/companion/direct-chat.ts. Keep a durable transfer receipt independent of mutable chat titles and thread deletion. Do not expose general phone RPCs to a move-only peer.

## Verify before enabling

Run two isolated daemons with the phone absent. Pair, move a real local commit with staged, unstaged and new files, open the destination and verify one continuation. Repeat with direct access blocked and the reference relay enabled. Verify no data passes through the relay on a successful direct route. Check stale reviews, wrong project, revocation during transfer, sleeping receiver, restarts and lost receipts. Confirm a move-only peer cannot perform unrelated actions.

Measure pairing separately. Compare warm and cold direct, relayed and phone-mediated moves using the same project and snapshot. Record connection time, transfer bytes, clone and restore time, time to agent start and first reply. Report median and p95. Keep project content and credentials out of telemetry.
