import Foundation
import Observation

/// Choosing in 1Password for one open card: an item, then its field when it has more than one. Names only, never a value,
/// and only in memory while the list is open.
@MainActor @Observable
public final class OnePasswordList {
    /// Without an item, the items. With one, its fields.
    public typealias Load = @MainActor (DirectChatSecretChoice?) async throws -> [DirectChatSecretChoice]

    public struct Picked: Equatable, Sendable {
        public let id: String
        public let name: String
    }

    public var search = ""
    /// 1Password is being asked, and may be asking the person at the Mac.
    public private(set) var busy = true
    public private(set) var item: DirectChatSecretChoice?
    public private(set) var problem: DirectSecretFailure?
    private var items: [DirectChatSecretChoice] = []
    private var fields: [DirectChatSecretChoice] = []
    @ObservationIgnored private var asking: Task<Void, Never>?
    @ObservationIgnored private let load: Load
    /// The list is over: with what was picked, with why it couldn't open, or with neither when it was closed.
    @ObservationIgnored private let ended: (Picked?, DirectSecretFailure?) -> Void

    init(load: @escaping Load, ended: @escaping (Picked?, DirectSecretFailure?) -> Void) {
        self.load = load
        self.ended = ended
        ask(nil)
    }

    public var isEmpty: Bool { items.isEmpty }

    public var matching: [DirectChatSecretChoice] {
        guard item == nil else { return fields }
        let words = search.lowercased().split(whereSeparator: \.isWhitespace)
        return items.filter { one in
            let text = (one.name + " " + (one.vault ?? "")).lowercased()
            return words.allSatisfy { text.contains($0) }
        }
    }

    public func choose(_ choice: DirectChatSecretChoice) {
        guard !busy else { return }
        if let item { ended(Picked(id: choice.id, name: item.name + " · " + choice.name), nil) } else { ask(choice) }
    }

    public func back() {
        guard !busy else { return }
        item = nil
        fields = []
    }

    public func close() {
        asking?.cancel()
        ended(nil, nil)
    }

    private func ask(_ chosen: DirectChatSecretChoice?) {
        busy = true
        problem = nil
        asking = Task {
            do {
                let found = try await load(chosen)
                try Task.checkCancellation()
                busy = false
                guard let chosen else { return items = found }
                item = chosen
                fields = found
                if found.count == 1 { choose(found[0]) }
            } catch {
                guard !Task.isCancelled else { return }
                busy = false
                var failure = error as? DirectSecretFailure ?? .noAnswer
                if failure == .unavailable { failure = .noAnswer }
                if chosen == nil { ended(nil, failure) } else { problem = failure }
            }
        }
    }
}

extension OnePasswordList: CustomReflectable {
    nonisolated public var customMirror: Mirror { Mirror(self, children: []) }
}
