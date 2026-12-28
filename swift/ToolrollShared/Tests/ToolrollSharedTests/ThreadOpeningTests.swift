import Testing
import ToolrollShared

@MainActor
@Test func openingRetriesOnlyWhileVisible() async {
    let reader = ThreadOpening()
    var attempts = 0
    let failed: @MainActor @Sendable () async throws -> Void = { attempts += 1; throw CancellationError() }
    await reader.update("lead:a|one|1", send: failed)?.value
    await reader.update("lead:a|one|2", send: failed)?.value
    #expect(attempts == 2)
    reader.update(nil, send: failed)
    let cancelled = reader.update("lead:a|one|3") { attempts += 1 }
    reader.update(nil, send: failed)
    await cancelled?.value
    await reader.update("lead:a|one|4") { attempts += 1 }?.value
    reader.update(nil, send: failed)
    await reader.update("lead:a|one|5", send: failed)?.value
    #expect(attempts == 3)
    await reader.update("lead:a|two|6") { attempts += 1 }?.value
    #expect(attempts == 4)
    await reader.update("lead:a|three|7", send: failed)?.value
    await reader.update("lead:a|three|7", send: failed)?.value
    #expect(attempts == 6)
    await reader.update("lead:a|three|7", refresh: 1) { attempts += 1 }?.value
    await reader.update("lead:a|three|7", refresh: 2, send: failed)?.value
    #expect(attempts == 7)
}

@MainActor
@Test func liveChangesDuringAReadRefreshOnceMore() async {
    let reads = LiveRead()
    var displayed = [Int]()
    await reads.request {
        displayed.append(0)
        for revision in 1...40 {
            reads.request { displayed.append(revision) }
        }
    }.value
    #expect(displayed == [0, 40])
}
