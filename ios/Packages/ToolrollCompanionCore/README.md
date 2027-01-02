# Companion package

The iOS app imports **ToolrollCompanionCore**. It re-exports the two smaller libraries used by the Mac app. Keep phone-only state, approval flows and error messages in Core.

- **ToolrollCompanionTransport** owns pairing, discovery, connection policy, key storage and the encrypted relay. It has no SwiftUI or package dependencies.
- **ToolrollCompanionChat** provides the shared conversation view, chat models, Markdown blocks and source links. Source controls display the validated destination independently of the message’s link label.

## Pairing and reconnects

Each paired Mac has its own record and three keychain entries. A pinned client must refuse a record for another Mac and must never pair. Read failures must not overwrite the layout. Migrate a legacy record only after the new layout and its receipt are durable. Leave its keys at the original accounts. A locked keychain can be retried.

A connection may try up to four private direct addresses followed by one hosted relay. Check the machine identity before using the connection. A transient failure keeps the offline snapshot. An authenticated refusal or damaged pairing invalidates it. A superseded attempt must publish nothing.

## Terminal streams

The relay actor owns stream ordering, cancellation and the Noise session generation. Terminal records share its hosted traffic budget with requests, other watches and keepalives. Reserve capacity for those messages before accepting more typing. The terminal permit can revoke pending input before a write. Keep phone-specific terminal settings and challenges in Core and recheck the connection generation around their RPCs.
