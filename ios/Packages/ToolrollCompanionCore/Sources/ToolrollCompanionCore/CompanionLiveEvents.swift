import Foundation
import ToolrollShared

/// What the Mac's `device.hello` lists when it serves the room stream and four watches (src/companion/daemon.ts).
public enum LiveEventsFeature {
    /// `workspace.events`: the console's room stream (the same rooms GET /live serves the web pages).
    public static let flag = "workspace.events.v1"
    /// Four watches, and `run.watch.subscribe` with `file: "all"` (the main log and the helpers' on one watch).
    public static let watchesFlag = "watches.v2"
}

/// One event of `workspace.events`: a room and what happened to it, never its content. The phone reads again under its
/// own checks, as a web page does.
public enum LiveRoomEvent: Equatable, Sendable {
    /// What the room shows changed (or, the first time, where it stands now).
    case change(room: String)
    /// Operator-only `update` room pushed a checked `UpdateStatus` inline.
    case updateChange(UpdateStatus)
    /// This phone can no longer see the room (or it is gone): it hears nothing more of it.
    case gone(room: String)
    /// The stream fell behind: read everything again; the watch ends after this.
    case reload
    /// A keep-alive: every room proved this phone again. Its absence for `LiveEventsPolicy.tickTimeout` means the
    /// stream is dead.
    case tick
    /// A kind this build doesn't know (skipped).
    case other

    public static func decode(_ payload: Data) -> LiveRoomEvent {
        guard let object = try? JSONSerialization.jsonObject(with: payload) as? [String: Any], let kind = object["k"] as? String else { return .other }
        let room = object["room"] as? String
        switch kind {
        case "change":
            if room == UpdateFeature.room, let statusObj = object["status"],
               let statusData = try? JSONSerialization.data(withJSONObject: statusObj),
               let status = try? JSONDecoder().decode(UpdateStatus.self, from: statusData) {
                return .updateChange(status)
            }
            return room.map { .change(room: $0) } ?? .other
        case "gone": return room.map { .gone(room: $0) } ?? .other
        case "reload": return .reload
        case "tick": return .tick
        default: return .other
        }
    }

    /// A watch's CHUNK payloads as events, skipping kinds this build doesn't know (pulled on demand, as every watch is).
    static func decodeStream(_ raw: AsyncThrowingStream<Data, Error>) -> AsyncThrowingStream<LiveRoomEvent, Error> {
        let pull = PayloadPull(raw)
        return AsyncThrowingStream {
            while let payload = try await pull.next() {
                let event = decode(payload)
                if event != .other { return event }
            }
            return nil
        }
    }
}

/// A record of a run watch that carries both logs (`file: "all"`): which log it came from, and the record.
public struct TaggedLiveRecord: Equatable, Sendable {
    public let file: LiveStreamFile
    public let record: LiveRecord

    public init(file: LiveStreamFile, record: LiveRecord) {
        self.file = file
        self.record = record
    }

    private struct FileTag: Decodable { let file: LiveStreamFile? }

    public static func decode(_ payload: Data) -> TaggedLiveRecord? {
        let decoder = JSONDecoder()
        guard let record = try? decoder.decode(LiveRecord.self, from: payload), record.kind != .other else { return nil }
        let file = (try? decoder.decode(FileTag.self, from: payload))?.file ?? .main
        return TaggedLiveRecord(file: file, record: record)
    }

    static func decodeStream(_ raw: AsyncThrowingStream<Data, Error>) -> AsyncThrowingStream<TaggedLiveRecord, Error> {
        let pull = PayloadPull(raw)
        return AsyncThrowingStream {
            while let payload = try await pull.next() {
                if let tagged = decode(payload) { return tagged }
            }
            return nil
        }
    }
}

/// One consumer's pull through a watch's payloads.
private final class PayloadPull: @unchecked Sendable {
    private var iterator: AsyncThrowingStream<Data, Error>.Iterator
    init(_ raw: AsyncThrowingStream<Data, Error>) { iterator = raw.makeAsyncIterator() }
    func next() async throws -> Data? { try await iterator.next() }
}

/// What a pushed event asks the app to read again: only what it names.
public enum LiveRefreshTarget: Hashable, Sendable {
    /// The Work lists (and the running fleet): the workspace or the project summary changed.
    case work
    case phoneLocked
    case threads(pushed: Bool)
    /// One task's steps.
    case task(String)
    /// One run on the Agents board.
    case run(Int)
    /// The lead conversation (or a task's, by its id).
    case chat(task: String?)
    /// A roadmap board changed (`roadmap` or `roadmap:<boardId>`).
    case roadmap(boardId: String)
    /// Toolroll's own update status changed (inline status when pushed, nil when the phone should re-read).
    case update(UpdateStatus?)
    /// Everything on screen (the stream fell behind).
    case everything

    public func refreshesFleet(inChat: Bool) -> Bool {
        switch self {
        case .work, .everything: inChat
        case .run: true
        default: false
        }
    }
}

/// A task can cover the tab that opened it. Keep its list and badge current even when no list is on screen.
@MainActor
public final class LiveInboxReads {
    private var reads: [WorkView: LiveRead] = [:]
    private let read: @MainActor (WorkView) async -> Void

    public init(read: @escaping @MainActor (WorkView) async -> Void) { self.read = read }

    @discardableResult
    public func request(_ view: WorkView) -> Task<Void, Never> {
        let pending = reads[view] ?? LiveRead()
        reads[view] = pending
        return pending.request { [read] in await read(view) }
    }

    @discardableResult
    public func openedThread(_ send: @MainActor () async throws -> Void) async throws -> Task<Void, Never> {
        try await send()
        return request(.needsYou)
    }

    @discardableResult
    public func refresh(_ target: LiveRefreshTarget) -> Task<Void, Never>? {
        guard target == .work || target == .everything else { return nil }
        return request(.needsYou)
    }
}

public enum LiveEventsPolicy {
    /// While the stream is down (or the Mac has none), screens read this often instead of their old 5–15 s loops.
    public static let fallbackPoll: Duration = .seconds(60)
    /// The Mac ticks every 15 s; three missed ticks mean the stream is dead and is opened again.
    public static let tickTimeout: Duration = .seconds(45)
    /// Waits before opening the stream again after it ended or failed: quick at first, then every 30 s.
    public static let reconnectDelays: [Duration] = [.seconds(1), .seconds(2), .seconds(5), .seconds(15), .seconds(30)]

    public static func reconnectDelay(attempt: Int) -> Duration {
        reconnectDelays[min(max(attempt, 0), reconnectDelays.count - 1)]
    }

    public static func jitteredDelay(attempt: Int) -> Duration {
        min(.seconds(30), reconnectDelay(attempt: attempt) * Double.random(in: 0.9...1.1))
    }

    /// Rooms one stream may ask for (the Mac's LIVE_ROOMS_PER_PAGE), and run rooms among them (DEVICE_AGENT_ROOMS).
    public static let maxRooms = 6
    public static let maxRunRooms = 4

    /// The rooms the phone joins: the workspace always, the task on screen, the lead conversation for an approver, then
    /// the running runs (Running), as many as fit. A run's room hears its log grow, which no workspace write says.
    /// The project summary is the web's sidebar; the phone's Work lists already follow `workspace`.
    public static func rooms(task: String?, runs: [Int] = [], chat: Bool, threads: Bool = false, roadmap: Bool = false, updates: Bool = false) -> [String] {
        var rooms = ["workspace"]
        if threads { rooms.append("threads") }
        if updates { rooms.append(UpdateFeature.room) }
        if roadmap { rooms.append("roadmap") }
        if let task, !task.isEmpty, let encoded = task.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-_.~"))) {
            rooms.append("task:\(encoded)")
        }
        if chat { rooms.append("chat") }
        var added = Set<Int>()
        let fit = min(maxRunRooms, max(0, maxRooms - rooms.count))
        for run in runs where run > 0 && added.count < fit && !added.contains(run) {
            added.insert(run)
            rooms.append("agent:\(run)")
        }
        return rooms
    }

    /// What an older Mac (one that refuses a whole set when one room is missing) is asked for instead: the rooms that
    /// can't be missing.
    public static func essential(_ rooms: [String]) -> [String] {
        rooms.filter { $0 == "workspace" || $0 == "chat" }
    }

    /// What to read again for one event, or nil (a tick reads nothing).
    public static func refresh(for event: LiveRoomEvent) -> LiveRefreshTarget? {
        switch event {
        case .tick, .other: return nil
        case .reload: return .everything
        case .updateChange(let status): return .update(status)
        case .change(room: "threads"): return .threads(pushed: true)
        case .gone(room: "threads"): return .threads(pushed: false)
        case .change(let room), .gone(let room): return target(of: room)
        }
    }

    static func target(of room: String) -> LiveRefreshTarget? {
        if room == "passkey" { return .phoneLocked }
        if room == "workspace" || room == "summary" { return .work }
        if room == UpdateFeature.room { return .update(nil) }
        if room == "roadmap" { return .roadmap(boardId: "global") }
        if room.hasPrefix("roadmap:") {
            let decoded = String(room.dropFirst("roadmap:".count)).removingPercentEncoding
            return .roadmap(boardId: (decoded?.isEmpty == false ? decoded! : "global"))
        }
        if room == "chat" { return .chat(task: nil) }
        if room.hasPrefix("chat?task=") { return .chat(task: String(room.dropFirst("chat?task=".count)).removingPercentEncoding) }
        if room.hasPrefix("task:") { return String(room.dropFirst("task:".count)).removingPercentEncoding.map { .task($0) } }
        if room.hasPrefix("agent:"), let run = Int(room.dropFirst("agent:".count)) { return .run(run) }
        return nil
    }
}

/// The phone's one room stream: opens `workspace.events`, hands each event's read-again target on, and reopens the
/// stream (with backoff) when it ends, fails, or goes quiet past the tick timeout. `onState(true)` once a stream is
/// open, `onState(false)` while it is down: screens poll slowly only then. A room the Mac says is `gone` (a deleted
/// task, a run this phone can't see) is left out when the stream opens again. Workspace and threads rejoin;
/// an older Mac that refuses the whole set (`not_found`) is asked again for only the essential rooms.
public struct LiveEventsLoop: Sendable {
    public typealias Open = @Sendable ([String]) async throws -> AsyncThrowingStream<LiveRoomEvent, Error>
    let rooms: [String]
    let open: Open
    let tickTimeout: Duration
    let delay: @Sendable (Int) -> Duration
    let now: @Sendable () -> ContinuousClock.Instant
    let sleeper: (@Sendable (Duration) async throws -> Void)?
    let onState: @Sendable (Bool) async -> Void
    let onRefresh: @Sendable (LiveRefreshTarget) async -> Void

    public init(rooms: [String], open: @escaping Open, tickTimeout: Duration = LiveEventsPolicy.tickTimeout,
                delay: @escaping @Sendable (Int) -> Duration = LiveEventsPolicy.jitteredDelay,
                now: @escaping @Sendable () -> ContinuousClock.Instant = { .now },
                sleep: (@Sendable (Duration) async throws -> Void)? = nil,
                onState: @escaping @Sendable (Bool) async -> Void, onRefresh: @escaping @Sendable (LiveRefreshTarget) async -> Void) {
        self.rooms = rooms
        self.open = open
        self.tickTimeout = tickTimeout
        self.delay = delay
        self.now = now
        self.sleeper = sleep
        self.onState = onState
        self.onRefresh = onRefresh
    }

    private func sleep(_ duration: Duration) async throws {
        if let sleeper { try await sleeper(duration) }
        else { try await Task.sleep(for: duration) }
    }

    private struct Quiet: Error {}

    /// The rooms the next open asks for: the first set, less any the Mac said are gone.
    private actor RoomSet {
        private var rooms: [String]
        init(_ rooms: [String]) { self.rooms = rooms }
        func current() -> [String] { rooms }
        /// Workspace and threads describe the current account, not a possibly deleted task or run.
        func drop(_ room: String) { if room != "workspace" && room != "threads" { rooms.removeAll { $0 == room } } }
        func narrow() { rooms = LiveEventsPolicy.essential(rooms) }
    }

    private actor Heard {
        private let now: @Sendable () -> ContinuousClock.Instant
        private var at: ContinuousClock.Instant
        init(_ now: @escaping @Sendable () -> ContinuousClock.Instant) { self.now = now; at = now() }
        private var received = false
        func recovered() -> Bool { received || age() >= .seconds(15) }
        func touch() { received = true; at = now() }
        func age() -> Duration { now() - at }
    }

    /// Runs until cancelled. A refusal the Mac gives for good (`unsupported`, `standing_revoked`, `invalid_params`) stops
    /// it: the screens keep their slow poll.
    public func run() async {
        var attempt = 0
        let rooms = RoomSet(self.rooms)
        // Each room's first `change` on a stream says where it stands. On the loop's first stream the screens have just
        // read for themselves, so it reads nothing; after a reconnect, or when the first open failed, it is how what
        // changed meanwhile gets read.
        var firstStream = true
        while !Task.isCancelled {
            let outcome = await watch(rooms, skipJoin: firstStream)
            guard !Task.isCancelled else { return }
            await onState(false)
            switch outcome {
            case .refused: return
            case .narrow: await rooms.narrow()
            case .recovered: attempt = 0
            case .failed: break
            }
            firstStream = false
            do { try await sleep(delay(attempt)) } catch { return }
            attempt = min(attempt + 1, LiveEventsPolicy.reconnectDelays.count - 1)
        }
    }

    private enum Outcome { case refused, narrow, recovered, failed }

    private func watch(_ rooms: RoomSet, skipJoin: Bool) async -> Outcome {
        var progress: Heard?
        do {
            let requested = await rooms.current()
            let stream = try await open(requested)
            let heard = Heard(now)
            progress = heard
            await onState(true)
            try await consume(stream, heard: heard, kept: rooms, skipJoin: skipJoin)
        } catch {
            switch (error as? CompanionRPCError)?.code {
            case CompanionRPCError.unsupported, "standing_revoked", "denied", "not_approver", "invalid_params":
                return .refused
            case CompanionRPCError.notFound where progress == nil:
                return .narrow
            default:
                break
            }
        }
        guard let progress else { return .failed }
        return await progress.recovered() ? .recovered : .failed
    }

    private func consume(_ stream: AsyncThrowingStream<LiveRoomEvent, Error>, heard: Heard,
                         kept: RoomSet, skipJoin: Bool) async throws {
        let timeout = tickTimeout
        try await withThrowingTaskGroup(of: Void.self) { group in
            group.addTask {
                var joined = Set<String>()
                var threadsGone = false
                for try await event in stream {
                    guard event != .other else { continue }
                    await heard.touch()
                    if case .gone(let room) = event {
                        if room == "threads" { threadsGone = true }
                        await kept.drop(room)
                    }
                    if threadsGone, event == .change(room: "threads") { continue }
                    if case .change(let room) = event, !joined.contains(room) {
                        joined.insert(room)
                        if skipJoin && room != "threads" && room != "passkey" { continue }
                    }
                    if let target = LiveEventsPolicy.refresh(for: event) { await onRefresh(target) }
                    if event == .reload { return }
                }
            }
            group.addTask {
                while !Task.isCancelled {
                    try await sleep(timeout / 3)
                    if await heard.age() > timeout { throw Quiet() }
                }
            }
            _ = try await group.next()
            group.cancelAll()
        }
    }
}

public struct TaskChatReconnect: Sendable {
    public enum Source: Sendable { case page, watch }

    private var pageWaits = 0
    private var watchWaits = 0

    public init() {}

    public mutating func recovered(_ source: Source) {
        switch source {
        case .page: pageWaits = 0
        case .watch: watchWaits = 0
        }
    }

    public mutating func nextDelay(_ source: Source) -> Duration {
        let attempt = source == .watch ? watchWaits : pageWaits
        let next = min(4, attempt + 1)
        switch source {
        case .page: pageWaits = next
        case .watch: watchWaits = next
        }
        return .seconds(min(30, 2 << attempt))
    }
}
