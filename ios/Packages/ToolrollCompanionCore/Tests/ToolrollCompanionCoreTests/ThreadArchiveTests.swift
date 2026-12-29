import Testing
@testable import ToolrollCompanionCore

@Test("Selection follows the visible identities and stays in edit mode at zero")
func threadSelection() {
    var selection = ThreadSelection()
    selection.enter("a")
    #expect(selection.ids == ["a"])
    selection.toggle("b")
    #expect(selection.ids == ["a", "b"])
    selection.toggle("a")
    #expect(selection.ids == ["b"])
    selection.selectAll(["a", "b", "c"])
    #expect(selection.ids.count == 3)
    selection.prune(["b", "c", "d"])
    #expect(selection.ids == ["b", "c"])
    selection.selectAll([])
    #expect(selection.active && !selection.canArchive)
    selection.end()
    #expect(!selection.active && selection.ids.isEmpty)
}

private let batch: [ArchiveItem] = [.task("a", stamp: "1"), .task("b", stamp: "2"), .list("direct:c")]

@MainActor
@Test("One unlock retries the same act, a stale family doesn't block the next act, and the list reloads once")
func archiveOrder() async {
    var sent = [String](), keys = [String]()
    var unlocks = 0, reloads = 0
    let result = await ArchiveBatch.run(batch, keys: .init(), owns: { true }, available: { true },
        unlock: { unlocks += 1 }, send: { item, key in
            sent.append(item.id)
            keys.append(key)
            if unlocks == 0 { throw CompanionRPCError(code: ApprovalCopy.stepUpRequired, message: "Locked") }
            if item == batch[1] { throw CompanionRPCError(code: "stale_task", message: "Changed") }
        }, reload: { _ in reloads += 1 })
    #expect(sent == ["task:a", "task:a", "task:b", "direct:c"])
    #expect(keys.first == keys.dropFirst().first && Set(keys).count == 3)
    #expect(unlocks == 1 && reloads == 1)
    #expect(result.failed == [batch[1]] && result.reasons == ["Changed"])
}

@MainActor
@Test("Unconfirmed archives keep the key across attempts only for the exact family and stamp")
func archiveRetry() async {
    let keys = ActionKeyLedger<WorkAction>()
    var sent = [String]()
    for fresh in [batch[0], batch[0], ArchiveItem.task("b", stamp: "1"), .task("a", stamp: "3")] {
        let item = fresh.id == batch[0].id ? batch[0] : fresh
        _ = await ArchiveBatch.run([item, batch[2]], keys: keys, owns: { true }, available: { true },
            latest: { $0.id == fresh.id ? fresh : $0 }, unlock: {}, send: { actual, key in
                #expect(actual == fresh)
                sent.append(key)
                throw CompanionConnectionError.closed
            }, reload: { _ in })
    }
    #expect(sent.count == 4)
    #expect(Set(sent.prefix(2)).count == 1)
    #expect(Set(sent).count == 3)
}

@MainActor
@Test("A limit, disconnect, revocation or cancelled unlock stops the remaining acts. A new Mac receives no reload")
func archiveStops() async {
    for reason in ["rate_limited", "offline", "standing_revoked", "cancel", "switch", "locked again",
                   CompanionRPCError.deadlineExceeded, ApprovalCopy.unavailable, ChatErrorCode.notApprover] {
        var current = true, online = true
        var sends = 0, reloads = 0, unlocks = 0
        let result = await ArchiveBatch.run(batch, keys: .init(), owns: { current }, available: { online },
            unlock: {
                unlocks += 1
                if reason == "cancel" { throw CancellationError() }
            }, send: { _, _ in
                sends += 1
                switch reason {
                case "switch": current = false
                case "offline": online = false
                case "cancel", "locked again": throw CompanionRPCError(code: ApprovalCopy.stepUpRequired, message: "Locked")
                default: throw CompanionRPCError(code: reason, message: reason)
                }
            }, reload: { _ in reloads += 1 })
        #expect(sends == (reason == "locked again" ? 2 : 1))
        #expect(unlocks <= 1)
        #expect(reloads == (current ? 1 : 0))
        #expect(result.failed == (["switch", "offline"].contains(reason) ? Array(batch.dropFirst()) : batch))
    }
}

@MainActor
@Test("Always ask closes the window after one task and personal filing can still continue")
func archiveAlwaysAsk() async {
    var order = [String]()
    let result = await ArchiveBatch.run(batch, keys: .init(), owns: { true }, available: { true }, alwaysAsk: true,
        unlock: { order.append("unlock") }, relock: { order.append("lock") },
        send: { item, _ in order.append(item.id) }, reload: { _ in })
    #expect(order == ["unlock", "task:a", "lock", "direct:c"])
    #expect(result.failed == [batch[1]])
}

@Test("A read that predates an archive can't bring back a task or a quiet chat")
func archiveVisibility() throws {
    var state = ArchiveVisibility()
    func ticket() -> InboxTicket {
        InboxTicket(view: .all, epoch: 1, demo: false, order: .newest, archiveRevision: state.revision)
    }
    let earlier = ticket()
    var page = InboxPage(firstPage: try CompanionDemoFixtures.workRows())
    let task = try #require(page.rows.first)
    state.begin([.task(task.id, stamp: "s"), .list("direct:c")])
    let during = ticket()
    #expect(earlier != during)
    page.removeArchived(state.pending)
    #expect(!page.rows.contains(task))
    var lists = ListPreferences()
    #expect(!state.showsChat("c", status: .fine, lists: lists))
    lists["direct:c"] = .archived
    state.reconcile()
    #expect(during != ticket())
    #expect(!state.running && state.refreshing)
    let reads = ArchiveVisibility.inboxReads(requested: [.archived, .all, .needsYou], loaded: [.needsYou])
    #expect(reads.filter { !$0.quiet }.map { $0.view } == [.all, .archived])
    #expect(reads.filter { $0.quiet }.map { $0.view } == [.needsYou])
    state.finishRefresh()
    #expect(!state.refreshing)
    #expect(!state.showsChat("c", status: .fine, lists: lists))
    for status in [ThreadStatus.working, .asking, .stuck] {
        #expect(!status.canArchiveChat)
        #expect(state.showsChat("c", status: status, lists: lists))
    }
}

@MainActor
@Test("An unpaid lock is checked only until a fresh unlock succeeds")
func archiveOwedLock() async {
    var order = [String]()
    let result = await ArchiveBatch.run(batch, keys: .init(), owns: { true }, available: { true },
        windowSafe: { order.append("check"); return false }, unlock: { order.append("unlock") },
        send: { item, _ in order.append(item.id) }, reload: { _ in })
    #expect(order == ["check", "unlock", "task:a", "task:b", "direct:c"])
    #expect(result.failed.isEmpty)
}

@MainActor
@Test("Always ask skips a missing task before prompting and rejects a stamp changed during unlock")
func archiveMissingTask() async {
    for changed in [false, true] {
        var sent = [String](), unlocks = 0, locks = 0
        let result = await ArchiveBatch.run(batch, keys: .init(), owns: { true }, available: { true },
            latest: { item in
                if item == batch[0] { return nil }
                if item == batch[1], changed, unlocks > 0 { return .task("b", stamp: "3") }
                return item
            }, alwaysAsk: true, unlock: { unlocks += 1 }, relock: { locks += 1 },
            send: { item, _ in sent.append(item.id) }, reload: { _ in })
        #expect(unlocks == 1 && locks == 1)
        #expect(sent == (changed ? ["direct:c"] : ["task:b", "direct:c"]))
        #expect(result.failed == (changed ? Array(batch.prefix(2)) : [batch[0]]))
    }
}

@MainActor
@Test("Changing project stops sends but reconciles receipts on the same Mac without offering a stale retry")
func archiveChangeProject() async {
    var state = ArchiveVisibility()
    state.begin(batch)
    let first = state.batch
    var reloads = 0
    let result = await ArchiveBatch.run(batch, keys: .init(), owns: { true }, available: { !state.projectChanged },
        unlock: {}, send: { _, _ in state.changeProject() }, reload: { _ in
            state.reconcile()
            reloads += 1
        })
    #expect(result.archived == ["task:a"])
    #expect(state.projectChanged && !state.running && state.pending.isEmpty && reloads == 1)
    state.begin(batch)
    #expect(!state.projectChanged && state.batch != first)
}

@MainActor
@Test("A receipt seen after a timeout or a restore retires the old list archive key")
func archiveListReceipt() async {
    let item = batch[2]
    let keys = ActionKeyLedger<WorkAction>()
    var lists = ListPreferences()
    for restored in [false, true] {
        let original = keys.key(for: item.action)
        _ = await ArchiveBatch.run([item], keys: keys, owns: { true }, available: { true }, unlock: {},
            send: { _, _ in throw CompanionRPCError(code: CompanionRPCError.deadlineExceeded, message: "No answer") },
            reload: { _ in })
        keys.settleArchivedItems(in: lists)
        #expect(keys.pendingKey(for: item.action) == original)
        if restored {
            keys.settle(.archiveListItem(item.id), error: nil)
        } else {
            lists[item.id] = .archived
            keys.settleArchivedItems(in: lists)
            lists[item.id] = .normal
        }
        #expect(keys.key(for: item.action) != original)
    }
}

@Test("Each visit to a request has its own identity for selection and filing")
func archiveRequestIdentity() {
    let request = CompanionDemoFlow.need
    let entry = NeedsEntry.ask(request)
    #expect(entry.id != request.listKey)
    #expect(entry.filingKey == ArchiveItem.list(request.listKey).id)
}

@MainActor
@Test("With Always ask, an unlock whose answer was lost is locked again")
func lostUnlockRelocks() async {
    var relocks = 0, sent = 0
    let result = await ArchiveBatch.run(batch, keys: .init(), owns: { true }, available: { true }, alwaysAsk: true,
        unlock: { throw CompanionRPCError(code: CompanionRPCError.deadlineExceeded, message: "Your Mac didn't answer.") },
        relock: { relocks += 1 }, send: { _, _ in sent += 1 }, reload: { _ in })
    #expect(relocks == 1 && sent == 0 && result.archived.isEmpty)
}
