import Foundation
import Observation
import ToolrollCore
import ToolrollShared

extension CanvasPageReturn {
    var place: CanvasPageScope? {
        guard visible else { return nil }
        switch kind {
        case "thread": return .thread(id)
        case "task": return .task(id)
        default: return nil
        }
    }
}

@MainActor @Observable
final class CanvasPageSession {
    struct Source: Equatable {
        let scope: CanvasPageScope
        let client: ToolrollClient?

        static func == (lhs: Self, rhs: Self) -> Bool {
            lhs.scope == rhs.scope && lhs.client === rhs.client
        }
    }

    private(set) var source: Source?
    private(set) var list: CanvasPageList?
    private(set) var listFailed = false
    private(set) var detail: CanvasPageDetail?
    private(set) var name: String?
    private(set) var opener: String?
    var presentation = CanvasPagePresentation.closed
    var changes = false
    var writing = false

    func startPage() {
        guard list?.canEdit == true, list?.draftScope != nil, !applying else { return }
        close()
        presentation = .split
        writing = true
    }

    func didSave(_ value: CanvasPageDetail) {
        guard value.project.id == list?.project.id, value.draftScope == list?.draftScope else { return }
        loadID = UUID()
        detail = value
        name = value.page.slug
        changes = false
        failure = nil
        message = nil
        writing = false
        Task { await refresh() }
    }
    private(set) var message: String?
    var paneMessage: String? { receipt == name ? message : nil }

    func note(_ text: String?, for slug: String? = nil) {
        receipt = slug ?? name
        message = text
    }

    private(set) var failure: String?
    private(set) var applying = false
    private(set) var selections: [String: String] = [:]
    private(set) var receipt: String?
    private var loadID = UUID()
    private var refreshID = UUID()
    private var operation = UUID()
    var showLibrary = false
    var leftLibrary = false
    var focusComposer = 0

    var scope: CanvasPageScope? { source?.scope }
    var library: Bool { scope?.destination == nil }
    var open: Bool { presentation != .closed }
    var selected: CanvasPageOption? {
        guard let detail else { return nil }
        return selection(detail.page.slug, detail.options, detail.page.frontmatter.chosenOption)
    }

    func selection(_ name: String, _ options: [CanvasPageOption], _ chosen: String?) -> CanvasPageOption? {
        options.first { $0.key == (selections[name] ?? chosen) } ?? options.first
    }

    func select(_ key: String, for name: String) {
        selections[name] = key
        message = nil
    }

    func connect(_ next: Source) async {
        if source != next {
            close()
            source = next
            list = nil
            listFailed = false
            selections = [:]
            receipt = nil
            opener = nil
            applying = false
            operation = UUID()
            showLibrary = false
        }
        await refresh()
    }

    func refresh() async {
        guard let source, let client = source.client, opener?.hasPrefix("reply-") != true else { return }
        if case .thread(let id) = source.scope, !ToolrollClient.isHex32ThreadId(id) { return }
        if source.scope == .task("") { return }
        let id = UUID()
        refreshID = id
        do {
            let fresh = try await client.canvasPages(source.scope)
            guard self.source == source, refreshID == id, !Task.isCancelled else { return }
            if let list, list.project.id != fresh.project.id {
                close()
                selections = [:]
            }
            list = fresh
            listFailed = false
        } catch {
            if self.source == source, refreshID == id, !Task.isCancelled { listFailed = true }
        }
    }

    func setReplyAccess(_ editable: Bool) {
        if opener?.hasPrefix("reply-") == true { list?.canEdit = editable }
    }

    func showReply(_ page: LeadPage, client: ToolrollClient?, demo: Bool, editable: Bool) {
        guard !writing, !applying, let project = page.project, let slug = page.slug else { return }
        if list?.project.id != project { close() }
        let identity = CanvasPageProject(id: project, name: "")
        let scope = CanvasPageScope.project(project)
        source = Source(scope: scope, client: client)
        refreshID = UUID()
        list = CanvasPageList(project: identity, canEdit: editable, pages: [], total: 0)
        selections = [:]
        show(slug)
        opener = "reply-\(page.id)"
        if demo {
            let options = page.options ?? []
            let body = options.isEmpty ? "Refund each order using the amount on the receipt." :
                "## Option A: Per item\nRound the discount on each item.\n\n## Option B: Per order\nRound once, after adding all discounts."
            detail = CanvasPageDetail(project: identity, page: .init(slug: slug, path: "docs/pages/\(slug).md",
                frontmatter: .init(title: page.title ?? "Page", genre: options.isEmpty ? "note" : "ab-decision",
                                   status: "draft", chosenOption: page.chosenOption), digest: "demo", body: body),
                canEdit: false, options: options, returns: [])
        }
    }

    func show(_ slug: String) {
        guard !writing, name != slug || !open else { return }
        if !open {
            opener = slug
            presentation = .split
        }
        changes = false
        message = nil
        name = slug
        detail = nil
        failure = nil
        loadID = UUID()
    }

    func close(keepMessage: Bool = false) {
        writing = false
        presentation = .closed
        name = nil
        loadID = UUID()
        detail = nil
        failure = nil
        if !keepMessage { message = nil }
    }

    func pageUnavailable() {
        loadID = UUID()
        detail = nil
        failure = "This page changed or is no longer available."
    }

    func load(again: Bool = false) async {
        guard let name, let client = source?.client, let project = list?.project.id,
              !writing, !applying, again || detail == nil || (changes && detail?.base == nil) else { return }
        let id = UUID()
        loadID = id
        failure = nil
        do {
            let head = changes
            let fresh = try await client.canvasPage(name, in: .project(project), head: head)
            guard id == loadID, !Task.isCancelled else { return }
            guard fresh.project.id == project else { throw ToolrollClientError.unauthenticated }
            if let detail, detail.page.digest != fresh.page.digest { note(Self.stale) }
            if head && fresh.base == nil { failure = "Couldn’t read the last saved version." }
            if opener?.hasPrefix("reply-") == true { list?.draftScope = fresh.draftScope }
            detail = fresh
        } catch {
            guard id == loadID, !Task.isCancelled else { return }
            if case ToolrollClientError.httpStatus(404, _) = error {
                failure = "This page was moved or deleted."
                detail = nil
            } else if detail != nil && changes {
                failure = "Couldn’t read the last saved version."
            } else {
                failure = "Couldn’t read this page."
            }
        }
    }

    static let stale = "This page changed. Check it and apply again."

    func apply(store: WorkbenchStore, card: CanvasPageSummary? = nil, to target: CanvasPageScope?) async {
        guard !writing, !applying, list?.canEdit == true, let source, let client = source.client, store.client === client,
              !store.activeProfile.isDemo, let project = list?.project.id,
              let slug = card?.slug ?? name else { return }
        let id = UUID()
        operation = id
        applying = true
        note(nil, for: slug)
        defer {
            if operation == id { applying = false }
        }
        do {
            let current: CanvasPageDetail
            if let detail, detail.page.slug == slug {
                current = detail
            } else if card != nil {
                current = try await client.canvasPage(slug, in: source.scope)
            } else { return }
            if let card, current.page.digest != card.digest { throw ToolrollClientError.httpStatus(409, "stale") }
            guard operation == id, store.client === client, current.canEdit == true,
                  current.project.id == project, current.page.slug == slug,
                  target == nil || current.returns.contains(where: { $0.place == target })
            else { throw ToolrollClientError.refused("Check the page before applying.") }
            let meta = current.page.frontmatter
            let option = selection(slug, current.options, meta.chosenOption)
            if let option {
                guard option.key != meta.chosenOption else { return }
                var saved = try await client.chooseCanvasPage(current, option: option.key)
                guard store.client === client else { return }
                if operation == id {
                    if name == slug {
                        loadID = UUID()
                        saved.base = detail?.base ?? current.base
                        detail = saved
                    }
                    if let i = list?.pages.firstIndex(where: { $0.slug == slug }) {
                        list?.pages[i].chosenOption = option.key
                        list?.pages[i].status = "decided"
                        list?.pages[i].digest = saved.page.digest
                        list?.pages[i].updatedAt = saved.page.frontmatter.updatedAt ?? meta.updatedAt ?? ""
                    }
                }
            }
            if let target {
                let line = CanvasPageApply.line(slug: slug, title: meta.title, option: option)
                store.appendPageLine(line, to: target)
                guard operation == id else { return }
                if !library {
                    if presentation == .focus { presentation = .split }
                    focusComposer += 1
                }
                let inline = name != slug && option != nil
                note(inline ? "Send the message when you’re ready." : "Applied. Send the message when you’re ready.", for: slug)
                if library { await navigate(target, store: store) }
            } else {
                note("Applied", for: slug)
            }
            if operation == id {
                applying = false
                if changes && detail?.base == nil && name == slug { await load() }
                await refresh()
            }
        } catch ToolrollClientError.httpStatus(409, _) {
            guard operation == id else { return }
            applying = false
            if name == slug {
                detail = nil
                await load()
            }
            await refresh()
            if operation == id { note(Self.stale, for: slug) }
        } catch {
            if operation == id { note("Couldn’t apply this page. Check it and try again.", for: slug) }
        }
    }

    @discardableResult
    func navigate(_ place: CanvasPageScope, store: WorkbenchStore) async -> Bool {
        guard let client = source?.client, store.client === client else { return false }
        switch place {
        case .thread(let id):
            if !store.chatThreads.contains(where: { $0.id == id }) { await store.refreshDirectChatDetail(threadId: id) }
            guard store.client === client, store.chatThreads.contains(where: { $0.id == id }) else {
                note("Couldn’t open this thread.")
                return false
            }
            store.selectChatThread(id)
            store.setChatThreadViewMode(.chat, for: id)
        case .task(let id):
            func available() -> Bool {
                store.workRowsResponse.rows.contains { $0.id == id } || store.archivedRows.contains { $0.id == id }
            }
            if !available() { await store.refreshWorkList() }
            guard store.client === client, available() else {
                note("Couldn’t open this task.")
                return false
            }
            await store.selectTask(id)
            guard store.client === client, store.selectedTaskId == id else { return false }
            store.taskViewMode = .activity
        default: return false
        }
        store.composerFocusTick += 1
        leftLibrary = true
        close()
        return true
    }
}

private extension WorkbenchStore {
    func appendPageLine(_ line: String, to scope: CanvasPageScope) {
        switch scope {
        case .thread(let id):
            var draft = chatReplyDrafts[id] ?? ComposerDraft()
            draft.restoreHistory(key: draftHistoryKey("chat:" + id))
            draft.appendCanvasLine(line)
            chatReplyDrafts[id] = draft
        case .task(let id):
            var draft = chats.taskSteerDrafts[id] ?? ComposerDraft()
            draft.restoreHistory(key: draftHistoryKey("task:" + id))
            draft.appendCanvasLine(line)
            chats.taskSteerDrafts[id] = draft
        default: break
        }
    }
}
