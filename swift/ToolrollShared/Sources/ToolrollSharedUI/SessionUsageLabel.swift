import Combine
import SwiftUI
import ToolrollShared

private struct Readings: EnvironmentKey {
    static let defaultValue: [Int: SessionUsage] = [:]
}

private extension EnvironmentValues {
    var readings: [Int: SessionUsage] {
        get { self[Readings.self] }
        set { self[Readings.self] = newValue }
    }
}

public struct SessionUsageLabel: View {
    @Environment(\.readings) private var readings
    private let run: Int?

    public init(run: Int?) { self.run = run }

    public var body: some View {
        if let run, let usage = readings[run] {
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
    @State private var values: [Int: SessionUsage] = [:]
    @State private var owner: String?

    func body(content: Content) -> some View {
        let active = phase == .active ? scope : nil
        content.environment(\.readings, active != nil && active == owner ? values : [:])
            .task(id: active) {
                values = [:]
                guard let active else { return }
                owner = active
                let ticks = Timer.publish(every: 5, on: .main, in: .common).autoconnect().prepend(Date())
                for await _ in ticks.values {
                    guard !Task.isCancelled else { return }
                    let result = try? await read()
                    guard !Task.isCancelled else { return }
                    let next = result ?? [:]
                    if values != next { values = next }
                }
            }
    }
}

public extension View {
    func watchSessionUsage(scope: String?, read: @escaping @MainActor () async throws -> [Int: SessionUsage]) -> some View {
        modifier(WatchUsage(scope: scope, read: read))
    }
}
