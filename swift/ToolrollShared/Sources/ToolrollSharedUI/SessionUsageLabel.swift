import Combine
import Observation
import SwiftUI
import ToolrollShared

@MainActor @Observable
final class SessionUsageBox {
    @MainActor @Observable
    final class Entry {
        var value: SessionUsage
        init(_ value: SessionUsage) { self.value = value }
    }

    private var owner: String?
    private var entries: [Int: Entry] = [:]

    func reading(for run: Int, scope: String?) -> SessionUsage? {
        guard let scope, owner == scope else { return nil }
        return entries[run]?.value
    }

    func reset(owner nextOwner: String?) {
        if !entries.isEmpty { entries.removeAll() }
        if owner != nextOwner { owner = nextOwner }
    }

    func apply(_ next: [Int: SessionUsage], for scope: String) {
        guard owner == scope else { return }
        // Changing membership invalidates every label. A normal tick changes
        // just the entries whose readings moved.
        for run in entries.keys where next[run] == nil {
            entries.removeValue(forKey: run)
        }
        for (run, usage) in next {
            if let entry = entries[run] {
                if entry.value != usage { entry.value = usage }
            } else {
                entries[run] = Entry(usage)
            }
        }
    }
}

private struct SessionUsageReader: Equatable, Sendable {
    let box: SessionUsageBox?
    let scope: String?

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.box === rhs.box && lhs.scope == rhs.scope
    }
}

private enum SessionUsageReaderKey: EnvironmentKey {
    static let defaultValue = SessionUsageReader(box: nil, scope: nil)
}

private extension EnvironmentValues {
    var sessionUsageReader: SessionUsageReader {
        get { self[SessionUsageReaderKey.self] }
        set { self[SessionUsageReaderKey.self] = newValue }
    }
}

public struct SessionUsageLabel: View {
    @Environment(\.sessionUsageReader) private var reader
    private let run: Int?

    public init(run: Int?) { self.run = run }

    public var body: some View {
        if let run, let usage = reader.box?.reading(for: run, scope: reader.scope) {
            Text(verbatim: usage.label).font(.footnote).monospacedDigit().foregroundStyle(.secondary)
        }
    }
}

// One request per visible list, never per row. Keep readings out of the saved
// work snapshot and clear them on failure, backgrounding or changing accounts.
private struct WatchUsage: ViewModifier {
    let scope: String?
    let read: @MainActor () async throws -> [Int: SessionUsage]
    @Environment(\.scenePhase) private var phase
    @State private var box = SessionUsageBox()

    func body(content: Content) -> some View {
        let active = phase == .active ? scope : nil
        content.environment(\.sessionUsageReader, SessionUsageReader(box: box, scope: active))
            .onChange(of: active) { _, next in
                if next == nil { box.reset(owner: nil) }
            }
            .onDisappear { box.reset(owner: nil) }
            .task(id: active) {
                guard !Task.isCancelled else { return }
                box.reset(owner: active)
                guard let active else { return }
                let ticks = Timer.publish(every: 5, on: .main, in: .common).autoconnect()
                    .map { _ in () }.prepend(())
                for await _ in ticks.values {
                    guard !Task.isCancelled else { return }
                    let result = try? await read()
                    guard !Task.isCancelled else { return }
                    box.apply(result ?? [:], for: active)
                }
            }
    }
}

public extension View {
    func watchSessionUsage(scope: String?, read: @escaping @MainActor () async throws -> [Int: SessionUsage]) -> some View {
        modifier(WatchUsage(scope: scope, read: read))
    }
}
