import Foundation
import ToolrollCompanionCore

/// One paired Mac's connection: a client pinned to that Mac (it refuses any other Mac's record and never pairs), and the
/// data sources that talk over it. A request made through a link can only ever reach that link's Mac: if the person
/// switches Macs meanwhile, the request fails on its own (closed) link instead of going to the new one.
@MainActor
final class MacLink {
    let id: String
    let pin: CompanionMacPin
    let client: CompanionRelayClient
    let source: LiveCompanionSource
    let canvas: LiveCanvasSource
    /// A background read of this Mac for All Macs and the widgets, while it isn't the one on screen.
    var glance: Task<Void, Never>?

    init(mac: PairedMac, discover: @escaping CompanionDirectDiscovery) {
        id = mac.id
        pin = CompanionMacPin(record: mac.record)
        client = CompanionRelayClient(pinnedTo: pin, discover: discover, sleep: { try await Task.sleep(for: $0) })
        source = LiveCompanionSource(client: client)
        canvas = LiveCanvasSource(client: client)
    }
}
