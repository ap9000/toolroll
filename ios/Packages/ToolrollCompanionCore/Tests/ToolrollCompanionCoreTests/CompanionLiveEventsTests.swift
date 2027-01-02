import Foundation
import Testing
@testable import ToolrollCompanionCore
import ToolrollShared

/// What the loop said, in order (the events loop runs off the main actor).
private actor Seen {
    let changes = Changes()
    var refreshes: [LiveRefreshTarget] = []
    var states: [Bool] = []
    var opens = 0
    func refresh(_ target: LiveRefreshTarget) { refreshes.append(target); changes.note() }
    func state(_ up: Bool) { states.append(up); changes.note() }
    func opened() -> Int { opens += 1; return opens }
}

@Test("workspace.events records decode to a room and what happened; unknown kinds and missing rooms are skipped")
func liveRoomEventDecode() {
    #expect(LiveRoomEvent.decode(Data(#"{"k":"change","room":"task:t-1"}"#.utf8)) == .change(room: "task:t-1"))
    #expect(LiveRoomEvent.decode(Data(#"{"k":"gone","room":"workspace"}"#.utf8)) == .gone(room: "workspace"))
    #expect(LiveRoomEvent.decode(Data(#"{"k":"reload"}"#.utf8)) == .reload)
    #expect(LiveRoomEvent.decode(Data(#"{"k":"tick"}"#.utf8)) == .tick)
    #expect(LiveRoomEvent.decode(Data(#"{"k":"change"}"#.utf8)) == .other)
    #expect(LiveRoomEvent.decode(Data(#"{"k":"here","room":"task:t-1"}"#.utf8)) == .other)
    #expect(LiveRoomEvent.decode(Data("not json".utf8)) == .other)
}

@Test("each event reads again only what it names; the rooms are the workspace, the task on screen and the lead chat")
func liveRefreshTargets() {
    #expect(LiveEventsPolicy.refresh(for: .change(room: "workspace")) == .work)
    #expect(LiveEventsPolicy.refresh(for: .change(room: "summary")) == .work)
    #expect(LiveEventsPolicy.refresh(for: .change(room: "task:t-1")) == .task("t-1"))
    #expect(LiveEventsPolicy.refresh(for: .gone(room: "task:t-1")) == .task("t-1"))
    #expect(LiveEventsPolicy.refresh(for: .change(room: "agent:42")) == .run(42))
    #expect(LiveEventsPolicy.refresh(for: .change(room: "chat")) == .chat(task: nil))
    #expect(LiveEventsPolicy.refresh(for: .change(room: "chat?task=t-2")) == .chat(task: "t-2"))
    #expect(LiveEventsPolicy.refresh(for: .reload) == .everything)
    #expect(LiveEventsPolicy.refresh(for: .tick) == nil)
    #expect(LiveEventsPolicy.rooms(task: nil, chat: false) == ["workspace"])
    #expect(LiveEventsPolicy.rooms(task: "t-1", chat: true) == ["workspace", "task:t-1", "chat"])
    #expect(LiveEventsPolicy.reconnectDelay(attempt: 0) == .seconds(1))
    #expect(LiveEventsPolicy.reconnectDelay(attempt: 99) == .seconds(30))
    var retries = TaskChatReconnect()
    for seconds in [2, 4, 8, 16, 30, 30] {
        retries.recovered(.page)
        #expect(retries.nextDelay(.watch) == .seconds(seconds))
        #expect(retries.nextDelay(.page) == .seconds(2))
    }
    retries.recovered(.watch)
    #expect(retries.nextDelay(.watch) == .seconds(2))
    #expect(retries.nextDelay(.page) == .seconds(4))
}

@Test("a run watch carrying both logs says which each record came from")
func taggedLiveRecords() {
    #expect(TaggedLiveRecord.decode(Data(#"{"k":"say","t":["hi"],"file":"sub"}"#.utf8))?.file == .sub)
    #expect(TaggedLiveRecord.decode(Data(#"{"k":"say","t":["hi"]}"#.utf8))?.file == .main)
    #expect(TaggedLiveRecord.decode(Data(#"{"k":"nonsense-kind"}"#.utf8)) == nil)
}

@Test("a pushed change is read again with no poll and no timer; the join's own changes read nothing on the first stream", .timeLimit(.minutes(1)))
func pushedChangeReadsAgain() async throws {
    let seen = Seen(), clock = ManualClock() // Never moved: nothing below can come from a timer.
    let (stream, push) = AsyncThrowingStream<LiveRoomEvent, Error>.makeStream()
    let loop = LiveEventsLoop(rooms: ["workspace", "task:t-1"], open: { rooms in
        #expect(rooms == ["workspace", "task:t-1"])
        _ = await seen.opened()
        return stream
    }, now: { clock.instant }, sleep: { try await clock.sleep($0) }, onState: { await seen.state($0) }, onRefresh: { await seen.refresh($0) })
    let running = Task { await loop.run() }
    defer { running.cancel() }
    try await seen.changes.until("the stream is up") { await seen.states == [true] }
    push.yield(.change(room: "workspace"))
    push.yield(.change(room: "task:t-1"))
    push.yield(.tick)
    // A write on the Mac: the task's room changes again.
    push.yield(.change(room: "task:t-1"))
    try await seen.changes.until("the task is read again") { await seen.refreshes == [.task("t-1")] }
    push.yield(.change(room: "workspace"))
    try await seen.changes.until("the work list is read again") { await seen.refreshes == [.task("t-1"), .work] }
    #expect(await seen.opens == 1)
}

@Test("a stream that goes quiet past the tick timeout is opened again, and that stream's join reads what changed meanwhile", .timeLimit(.minutes(1)))
func quietStreamReopens() async throws {
    let seen = Seen(), clock = ManualClock()
    let second = AsyncThrowingStream<LiveRoomEvent, Error>.makeStream()
    let loop = LiveEventsLoop(rooms: ["workspace"], open: { _ in
        if await seen.opened() == 1 { return AsyncThrowingStream { _ in } } // silent: never ticks
        return second.stream
    }, tickTimeout: .seconds(45), delay: { _ in .seconds(1) }, now: { clock.instant }, sleep: { try await clock.sleep($0) },
       onState: { await seen.state($0) }, onRefresh: { await seen.refresh($0) })
    let running = Task { await loop.run() }
    defer { running.cancel() }
    try await clock.slept.until("the first look at the quiet stream") { clock.deadlines == [.seconds(15)] }
    clock.advance(by: .seconds(45))
    try await clock.slept.until("45 s is not past the limit yet") { clock.deadlines == [.seconds(60)] }
    #expect(await seen.states == [true])
    clock.advance(by: .seconds(15))
    try await clock.slept.until("the wait before opening again") { clock.deadlines == [.seconds(61)] }
    #expect(await seen.opens == 1)
    clock.advance(by: .seconds(1))
    try await seen.changes.until("opened again") { await seen.states == [true, false, true] }
    #expect(await seen.opens == 2)
    second.continuation.yield(.change(room: "workspace"))
    try await seen.changes.until("the work list is read after the reconnect") { await seen.refreshes == [.work] }
    #expect(await seen.states == [true, false, true])
}

@Test("a change made while the first stream could not open is read once a stream is up, since no timed read runs then", .timeLimit(.minutes(1)))
func slowFirstOpenReadsWhatChanged() async throws {
    let seen = Seen(), clock = ManualClock()
    let (stream, push) = AsyncThrowingStream<LiveRoomEvent, Error>.makeStream()
    let loop = LiveEventsLoop(rooms: ["workspace", "task:t-1"], open: { _ in
        if await seen.opened() == 1 { throw CompanionConnectionError.closed }
        return stream
    }, delay: { _ in .seconds(1) }, now: { clock.instant }, sleep: { try await clock.sleep($0) },
       onState: { await seen.state($0) }, onRefresh: { await seen.refresh($0) })
    let running = Task { await loop.run() }
    defer { running.cancel() }
    try await clock.slept.until("the wait before opening again") { clock.deadlines == [.seconds(1)] }
    clock.advance(by: .seconds(1))
    try await seen.changes.until("the stream is up") { await seen.states == [false, true] }
    // The join says where each room stands; the event after it ends the wait whether or not the join was read.
    push.yield(.change(room: "workspace"))
    push.yield(.change(room: "task:t-1"))
    push.yield(.reload)
    try await seen.changes.until("the join was heard") { await seen.refreshes.last == .everything }
    #expect(await seen.refreshes == [.work, .task("t-1"), .everything])
}

@Test("a Mac without the room stream stops the loop for good: screens keep their slow poll")
func unsupportedStops() async {
    let seen = Seen()
    let loop = LiveEventsLoop(rooms: ["workspace"], open: { _ in
        _ = await seen.opened()
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Update Toolroll on your Mac for live updates.")
    }, onState: { await seen.state($0) }, onRefresh: { await seen.refresh($0) })
    await loop.run()
    #expect(await seen.opens == 1)
    #expect(await seen.states == [false])
}

/// The rooms each open asked for, in order.
private actor Asked {
    let changes = Changes()
    var sets: [[String]] = []
    func ask(_ rooms: [String]) -> Int { sets.append(rooms); changes.note(); return sets.count }
}

@Test("running runs join as agent rooms after the workspace, task and chat, deduplicated and capped at six rooms and four runs")
func liveRoomsCap() {
    #expect(LiveEventsPolicy.rooms(task: nil, runs: [7, 7, 8], chat: false) == ["workspace", "agent:7", "agent:8"])
    #expect(LiveEventsPolicy.rooms(task: nil, runs: [1, 2, 3, 4, 5], chat: false) == ["workspace", "agent:1", "agent:2", "agent:3", "agent:4"])
    let full = LiveEventsPolicy.rooms(task: "t-1", runs: [1, 2, 3, 4, 5], chat: true)
    #expect(full == ["workspace", "task:t-1", "chat", "agent:1", "agent:2", "agent:3"])
    #expect(full.count <= LiveEventsPolicy.maxRooms)
    #expect(LiveEventsPolicy.essential(full) == ["workspace", "chat"])
}

@Test("a room the Mac says is gone is left out when the stream opens again; the workspace keeps streaming meanwhile", .timeLimit(.minutes(1)))
func goneRoomDroppedOnReopen() async throws {
    let seen = Seen(), asked = Asked()
    let first = AsyncThrowingStream<LiveRoomEvent, Error>.makeStream()
    let second = AsyncThrowingStream<LiveRoomEvent, Error>.makeStream()
    let loop = LiveEventsLoop(rooms: ["workspace", "task:t-deleted", "agent:9"], open: { rooms in
        await asked.ask(rooms) == 1 ? first.stream : second.stream
    }, tickTimeout: .seconds(600), delay: { _ in .milliseconds(10) },
       onState: { await seen.state($0) }, onRefresh: { await seen.refresh($0) })
    let running = Task { await loop.run() }
    defer { running.cancel() }
    try await seen.changes.until("the stream is up") { await seen.states == [true] }
    first.continuation.yield(.gone(room: "task:t-deleted"))
    first.continuation.yield(.change(room: "workspace"))
    first.continuation.yield(.change(room: "workspace"))
    // The task screen reads again (and shows the task is gone); the workspace still arrives.
    try await seen.changes.until("gone task read, then the work list") { await seen.refreshes == [.task("t-deleted"), .work] }
    first.continuation.finish()
    try await asked.changes.until("opened again") { await asked.sets.count == 2 }
    #expect(await asked.sets[1] == ["workspace", "agent:9"])
}

@Test("Losing threads restores polling while workspace stays up, then the next stream rejoins threads", .timeLimit(.minutes(1)))
func threadsRejoin() async throws {
    let seen = Seen(), asked = Asked()
    let first = AsyncThrowingStream<LiveRoomEvent, Error>.makeStream()
    let second = AsyncThrowingStream<LiveRoomEvent, Error>.makeStream()
    let rooms = LiveEventsPolicy.rooms(task: nil, chat: false, threads: true)
    let loop = LiveEventsLoop(rooms: rooms, open: { rooms in
        await asked.ask(rooms) == 1 ? first.stream : second.stream
    }, delay: { _ in .zero }, onState: { await seen.state($0) }, onRefresh: { await seen.refresh($0) })
    let running = Task { await loop.run() }
    defer { running.cancel() }
    first.continuation.yield(.change(room: "workspace"))
    first.continuation.yield(.change(room: "threads"))
    first.continuation.yield(.gone(room: "threads"))
    first.continuation.yield(.change(room: "threads")) // A late frame cannot rejoin a dropped room.
    first.continuation.yield(.change(room: "workspace"))
    try await seen.changes.until("workspace still pushes") { await seen.refreshes.last == .work }
    #expect(await seen.states == [true])
    #expect(await seen.refreshes == [.threads(pushed: true), .threads(pushed: false), .work])
    first.continuation.finish()
    second.continuation.yield(.change(room: "workspace"))
    try await seen.changes.until("workspace rejoined") { await seen.refreshes.count == 4 }
    #expect(await asked.sets == [rooms, rooms])
    #expect(await seen.refreshes.last == .work)
    second.continuation.yield(.change(room: "threads"))
    try await seen.changes.until("threads push again") { await seen.refreshes.last == .threads(pushed: true) }
}

@Test("an older Mac that refuses the whole set as not_found is asked again for only the workspace and chat", .timeLimit(.minutes(1)))
func notFoundFallsBack() async throws {
    let seen = Seen(), asked = Asked()
    let (stream, _) = AsyncThrowingStream<LiveRoomEvent, Error>.makeStream()
    let loop = LiveEventsLoop(rooms: ["workspace", "task:t-deleted", "chat", "agent:3"], open: { rooms in
        if await asked.ask(rooms) == 1 { throw CompanionRPCError(code: CompanionRPCError.notFound, message: "No such task.") }
        return stream
    }, tickTimeout: .seconds(600), delay: { _ in .milliseconds(10) },
       onState: { await seen.state($0) }, onRefresh: { await seen.refresh($0) })
    let running = Task { await loop.run() }
    defer { running.cancel() }
    try await seen.changes.until("the stream is up") { await seen.states == [false, true] }
    #expect(await asked.sets == [["workspace", "task:t-deleted", "chat", "agent:3"], ["workspace", "chat"]])
}

@Test("Queued watches back off until a valid event or a stable interval, then stop immediately on revocation", .timeLimit(.minutes(1)))
func queuedWatchRecovery() async throws {
    let clock = ManualClock(), seen = Seen()
    let stable = AsyncThrowingStream<LiveRoomEvent, Error>.makeStream()
    let loop = LiveEventsLoop(rooms: ["workspace"], open: { _ in
        let index = await seen.opened()
        if index == 8 { return stable.stream }
        return AsyncThrowingStream { stream in
            if index == 6 { stream.yield(.tick) }
            if index == 3 { stream.yield(.other) }
            if index == 9 { stream.finish(throwing: CompanionRPCError(code: "standing_revoked", message: "")) }
            else if index.isMultiple(of: 2) { stream.finish(throwing: CompanionConnectionError.closed) }
            else { stream.finish() }
        }
    }, tickTimeout: .seconds(300), delay: LiveEventsPolicy.reconnectDelay,
       now: { clock.instant }, sleep: { try await clock.sleep($0) },
       onState: { await seen.state($0) }, onRefresh: { _ in })
    let running = Task { await loop.run() }
    defer { running.cancel() }
    var elapsed = Duration.zero
    for seconds in [1, 2, 5, 15, 30, 1, 2] {
        let expected = elapsed + .seconds(seconds)
        try await clock.slept.until("retry after \(seconds)s") { clock.deadlines == [expected] }
        clock.advance(by: .seconds(seconds))
        elapsed = expected
    }
    let heartbeat = elapsed + .seconds(100)
    try await clock.slept.until("watch is open") { clock.deadlines == [heartbeat] }
    clock.advance(by: .seconds(15))
    stable.continuation.finish()
    let recovered = elapsed + .seconds(16)
    try await clock.slept.until("stable watch recovered") { clock.deadlines == [recovered] }
    clock.advance(by: .seconds(1))
    await running.value
    #expect(await seen.opens == 9)
    #expect(clock.pending == 0)
}
