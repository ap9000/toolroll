import Foundation
import os

final class ComputerUseTicket: Sendable {
    private let cancelled = OSAllocatedUnfairLock(initialState: false)
    func discard() { cancelled.withLock { $0 = true } }
    var valid: Bool { cancelled.withLock { !$0 } }

    func whileValid(_ write: () -> Int) throws -> Int {
        try cancelled.withLockUnchecked {
            guard !$0 else { throw BridgeError.changed }
            return write()
        }
    }
}

final class ComputerUseChannel: Sendable {
    struct Packet: Sendable {
        let id: Int64
        let bytes: Data
        let ticket: ComputerUseTicket?
    }

    let login: String
    let person: String
    let lifetime = ComputerUseTicket()
    private let queue = OSAllocatedUnfairLock(initialState: [Packet]())
    private let receive: @MainActor @Sendable (ComputerUseChannel, Int64, Data) -> Void

    init(login: String, person: String,
         receive: @escaping @MainActor @Sendable (ComputerUseChannel, Int64, Data) -> Void) {
        self.login = login
        self.person = person
        self.receive = receive
    }

    func dispatch(_ id: Int64, _ bytes: Data) {
        DispatchQueue.main.async { [self] in
            if lifetime.valid { receive(self, id, bytes) }
        }
    }

    func post(_ fields: [String: Any], reply: Int64 = 0, ticket: ComputerUseTicket? = nil) {
        var body = fields
        if reply == 0 {
            body["uid"] = geteuid()
            body["sessionId"] = login
        }
        guard let bytes = try? JSONSerialization.data(withJSONObject: body, options: [.withoutEscapingSlashes]),
              bytes.count < 6 * 1024 * 1024 - 1024 else { lifetime.discard(); return }
        queue.withLock {
            if $0.count >= 32 { lifetime.discard(); return }
            $0.append(Packet(id: reply, bytes: bytes, ticket: ticket))
        }
    }

    func take() -> Packet? {
        queue.withLock {
            while !$0.isEmpty {
                let packet = $0.removeFirst()
                if packet.ticket?.valid != false { return packet }
            }
            return nil
        }
    }
}
