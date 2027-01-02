import Foundation
import Observation
import ToolrollShared

@MainActor
@Observable
public final class LiveWatchStreamBuffer {
    public private(set) var feed = LiveWatchFeedBuilder()
    public private(set) var helpers = LiveWatchHelperBuilder()
    public private(set) var helperEntries: [WatchEntry] = []
    public private(set) var output = WatchOutput()

    // The gate coalesces callbacks, so all records must live outside the callback and observation.
    @ObservationIgnored private var queue = LiveWatchPendingBuffer()
    @ObservationIgnored private var watch: Watch?
    @ObservationIgnored private var dragging = false
    @ObservationIgnored private var sawEnd = false
    @ObservationIgnored private var delivery: Task<Void, Never>?
    private let sleep: @Sendable (Duration) async throws -> Void
    private let announce: @MainActor (LiveRecord) -> Void

    private struct Watch {
        let gate: ScrollPauseGate
        let key: String
        let scope: String
    }

    private var current: Watch? {
        guard let watch, watch.scope == watch.gate.scope else { return nil }
        return watch
    }

    public init(announce: @escaping @MainActor (LiveRecord) -> Void = { _ in },
                sleep: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }) {
        self.sleep = sleep
        self.announce = announce
    }

    public func start(run: Int, gate: ScrollPauseGate, scope: String) {
        stop()
        // Two sheets can briefly watch the same run during a navigation transition.
        watch = Watch(gate: gate, key: "live-watch:\(run):\(UUID())", scope: scope)
        sawEnd = false
    }

    public func stop() {
        cancelDelivery()
        if let watch { watch.gate.dropDeferred(key: watch.key) }
        watch = nil
        queue.clear()
        dragging = false
    }

    public func replace(main: [LiveRecord]? = nil, sub: [LiveRecord]? = nil) {
        guard let watch = current else { return }
        // An older Mac opens each log independently. A window supersedes only its own backlog.
        watch.gate.applyImmediately(clearingKey: watch.key) {
            if main != nil { queue.clearMain() }
            if sub != nil { queue.clearSub() }
            drainBufferedRecords()
            if let main {
                feed.replace(with: entries(for: main))
                output = WatchOutput(main)
            }
            if let sub {
                helpers.replace(with: entries(for: sub))
                helperEntries = HelperShelf.tail(sub, limit: queue.limit) { $0.kind == .child || $0.kind == .end }
                    .map { WatchEntry($0) }
            }
        }
    }

    private func entries(for window: [LiveRecord]) -> [LiveWatchEntry] {
        window.suffix(queue.limit).map { queue.makeEntry($0) }
    }

    public func append(_ record: LiveRecord, file: LiveStreamFile) {
        guard let watch = current else { return }
        switch file {
        case .main: queue.appendMain(record)
        case .sub: queue.appendSub(record)
        }
        if record.kind == .child || LiveWatchFeedBuilder.recordRequiresImmediateFlush(record) {
            flush()
        } else if !dragging {
            if watch.gate.isScrolling {
                scheduleFlush(watch)
            } else if delivery == nil {
                delivery = Task { [weak self, sleep] in
                    do { try await sleep(.milliseconds(40)) } catch { return }
                    guard let self, !Task.isCancelled, self.current?.key == watch.key else { return }
                    self.delivery = nil
                    self.scheduleFlush(watch)
                }
            }
        }
    }

    private func cancelDelivery() {
        delivery?.cancel()
        delivery = nil
    }

    // iOS 17 reports drags through GestureState and has no scroll phase callbacks.
    public func setDragging(_ active: Bool) {
        guard dragging != active else { return }
        dragging = active
        if !active, let watch = current, queue.pendingMainCount > 0 || queue.pendingSubCount > 0 {
            scheduleFlush(watch)
        }
    }

    private func scheduleFlush(_ watch: Watch) {
        watch.gate.applyOrDefer(key: watch.key, scope: watch.scope) { [weak self, key = watch.key] in
            guard let self, self.current?.key == key, !self.dragging else { return }
            self.drainBufferedRecords()
        }
    }

    public func flush() {
        guard let watch = current else { return }
        watch.gate.applyImmediately(clearingKey: watch.key) {
            drainBufferedRecords()
        }
    }

    public func finish(announceEnd: () -> Void) {
        guard current != nil else { return }
        flush()
        if !sawEnd {
            sawEnd = true
            announceEnd()
        }
    }

    private func drainBufferedRecords() {
        cancelDelivery()
        if queue.pendingMainCount > 0 {
            let main = queue.takeMainEntries()
            if main.dropped > 0 { feed.noteSkipped(main.dropped) }
            feed.append(contentsOf: main.entries)
            output.append(main.entries, skipped: main.dropped)
            for entry in main.entries {
                if entry.record.kind == .over { sawEnd = true }
                announce(entry.record)
            }
        }
        if queue.pendingSubCount > 0 {
            let sub = queue.takeSubEntries()
            for (stream, count) in sub.droppedByStream {
                helpers.noteSkipped(count, stream: stream)
            }
            helpers.append(contentsOf: sub.entries)
            var window = helperEntries
            if !sub.droppedByStream.isEmpty {
                let retained = Set(sub.entries.compactMap(\.record.stream))
                for (stream, count) in sub.droppedByStream.sorted(by: { $0.key < $1.key }) where retained.contains(stream) {
                    window.append(WatchEntry(.init(kind: .cut, stream: stream, dropped: count)))
                }
            }
            window.append(contentsOf: sub.entries.map { WatchEntry($0.record) })
            helperEntries = HelperShelf.tail(window, limit: queue.limit) {
                $0.record.kind == .child || $0.record.kind == .end || $0.record.kind == .cut
            }
        }
    }
}
