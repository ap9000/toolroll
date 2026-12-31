import Foundation
import ToolrollCompanionCore
import UIKit

/// The demo workspace's Canvas: a sample project with Web and App · iPhone screens drawn here (no network, nothing saved).
actor DemoCanvasPinStore {
    private var draftIds = Set<String>()
    private var items: [CanvasPin]

    init() {
        let at = ISO8601DateFormatter().string(from: Date().addingTimeInterval(-2 * 3600))
        items = [
            CanvasPin(id: "r-demo000001", screen: "app:ios/inbox", variant: .light, kind: .change, status: .filed,
                      body: "Give the Approve chip more room; it crowds the project name.", author: "alex", element: "Needs-you chip",
                      x: 0.30, y: 0.34, createdAt: at, task: CanvasPinTask(id: "t-auth-refresh", title: "Roomier needs-you chip", status: "building")),
            CanvasPin(id: "r-demo000002", screen: "app:ios/inbox", variant: .dark, kind: .comment, status: .open,
                      body: "The divider is hard to see in dark mode.", author: "alex", element: nil,
                      x: 0.62, y: 0.58, createdAt: at, task: nil),
            CanvasPin(id: "r-demo000003", screen: "web:work", variant: .desktop, kind: .change, status: .done,
                      body: "Show the running count next to the filter.", author: "sam", element: "Filter bar",
                      x: 0.45, y: 0.22, createdAt: at, task: CanvasPinTask(id: "t-frame-limits", title: "Running count in the filter", status: "done")),
        ]
    }

    func list(screen: String?) -> [CanvasPin] {
        items.filter { !draftIds.contains($0.id) && (screen == nil || $0.screen == screen) }
    }

    func create(screen: String, variant: CanvasVariant, key: String, idempotencyKey: String, kind: CanvasPinKind, body: String, x: Double, y: Double, createTask: Bool) -> CanvasPinActionResult {
        let suffix = idempotencyKey.replacingOccurrences(of: "-", with: "").lowercased()
        let id = "r-\(suffix.prefix(10))"
        if let saved = items.first(where: { $0.id == id }) {
            return CanvasPinActionResult(pin: saved, task: saved.task)
        }
        let now = ISO8601DateFormatter().string(from: Date())
        let task: CanvasPinTask? = createTask ? CanvasPinTask(id: "t-auth-refresh", title: String(body.prefix(60)), status: "queued") : nil
        let pin = CanvasPin(id: id, screen: screen, variant: variant,
                            kind: kind, status: task != nil ? .filed : .open, body: body, author: nil,
                            element: nil, x: x, y: y, createdAt: now, task: task, captureKey: key)
        if !createTask { draftIds.insert(id) }
        items.append(pin)
        return CanvasPinActionResult(pin: pin, task: task)
    }

    func deleteDraft(_ id: String, receipt: String) throws {
        let suffix = receipt.replacingOccurrences(of: "-", with: "").lowercased()
        guard id == "r-\(suffix.prefix(10))", draftIds.remove(id) != nil else { throw CancellationError() }
        items.removeAll { $0.id == id }
    }

    func fileTask(pinId: String) -> CanvasPinActionResult {
        guard let idx = items.firstIndex(where: { $0.id == pinId }) else { return CanvasPinActionResult(pin: nil) }
        let old = items[idx]
        guard old.kind != .options else { return CanvasPinActionResult(pin: old) }
        draftIds.remove(old.id)
        let task = old.task ?? CanvasPinTask(id: "t-auth-refresh", title: String(old.body.prefix(60)), status: "queued")
        let updated = CanvasPin(id: old.id, screen: old.screen, variant: old.variant, kind: old.kind, status: .filed,
                                body: old.body, author: old.author, element: old.element, x: old.x, y: old.y, createdAt: old.createdAt, task: task, captureKey: old.captureKey)
        items[idx] = updated
        return CanvasPinActionResult(pin: updated, task: task)
    }

    func setStatus(pinId: String, status: String) -> CanvasPinActionResult {
        guard let idx = items.firstIndex(where: { $0.id == pinId }) else { return CanvasPinActionResult(pin: nil) }
        let old = items[idx]
        let nextStatus: CanvasPinStatus = status == "addressed" ? .done : (old.task != nil ? .filed : .open)
        let updated = CanvasPin(id: old.id, screen: old.screen, variant: old.variant, kind: old.kind, status: nextStatus,
                                body: old.body, author: old.author, element: old.element, x: old.x, y: old.y, createdAt: old.createdAt, task: old.task, captureKey: old.captureKey)
        items[idx] = updated
        return CanvasPinActionResult(pin: updated, task: old.task)
    }
}

private actor DemoPage {
    let project = CanvasPageProject(id: "demo-shop", name: "Shop")
    let options = [
        CanvasPageOption(key: "A", title: "Round each item", preview: "Show the discount on every line of the receipt."),
        CanvasPageOption(key: "B", title: "Round the total", preview: "Add the discounts first, then round once at checkout.", recommended: true)
    ]
    let thread = DemoDirectChatBook.claudeThreadID
    let task = CompanionDemoFixtures.decideTask
    let slug = "discounts"
    var title = "How should we round discounts?"
    var editedBody: String?
    let editID = UUID().uuidString
    var undone = false
    func undo(_ card: LeadPage) throws {
        guard card.id == 3, card.undo == editID else { throw CanvasPageSaveFailure.readOnly }
        if undone { return }
        guard editedBody == nil, selection == nil else { throw CanvasPageConflict() }
        editedBody = try read(project.id, slug, false).page.body.replacingOccurrences(
            of: "The receipt should match the amount charged.", with: "Check the receipt before launch.")
        digest = UUID().uuidString
        undone = true
    }
    let payments = CanvasPageProject(id: "demo-payments", name: "payments-api")
    var notes: [String: CanvasPageDetail] = [:]
    let owner = "demo"
    var updated = Date.now.ISO8601Format()
    var selection: String?
    var digest = UUID().uuidString
    var receipts: [String: CanvasPageDetail] = [:]
    #if DEBUG
    private var failSave = ProcessInfo.processInfo.arguments.contains("--demo-page-save-failure")
    private var failThumbnail = ProcessInfo.processInfo.arguments.contains("--demo-page-thumbnail-failure")
    func checkThumbnail() throws {
        if failThumbnail { failThumbnail = false; throw CanvasImageError.malformed }
    }
    #endif

    init() {
        var page = CanvasPageDetail.Page(slug: "retries", path: "docs/pages/retries.md",
            frontmatter: .init(title: "Payment retries", genre: "spec", status: "draft"), digest: UUID().uuidString,
            body: "## Acceptance checks\n\n- [ ] Retry a timeout\n- [ ] Confirm the customer was charged once")
        page.frontmatter.updatedAt = Date().addingTimeInterval(-3600).ISO8601Format()
        var sample = CanvasPageDetail(project: payments, page: page, canEdit: true, options: [], returns: [])
        sample.draftScope = owner
        notes[payments.id + ":" + page.slug] = sample
        for (slug, title, genre, body) in [
            ("checkout", "Checkout review", "deck", "## The receipt\nRound once at checkout.\n\n### Presenter notes\nShow a half-cent discount.\n\n## Next step\nCompare the receipt with the charge."),
            ("tax", "Tax calculations", "spec", "Apply discounts before calculating tax."),
            ("returns", "Returns", "note", "Refund the price shown on the original receipt.")
        ] {
            let page = CanvasPageDetail.Page(slug: slug, path: "docs/pages/\(slug).md",
                frontmatter: .init(title: title, genre: genre, status: "draft"), digest: UUID().uuidString, body: body)
            var item = CanvasPageDetail(project: project, page: page, canEdit: true, options: [],
                returns: [.init(kind: "task", id: task, href: "/t/" + task, title: "Make the refresh cookie strict", visible: true)])
            item.draftScope = owner
            notes[project.id + ":" + slug] = item
        }
    }

    func list(_ place: CanvasPagePlace?, other: Bool = false) -> CanvasPageList {
        let target = other ? payments : project
        let row = CanvasPageSummary(slug: slug, title: title, genre: "ab-decision", status: selection == nil ? "active" : "decided",
                                    updatedAt: updated, path: "docs/pages/discounts.md", digest: digest, threadIds: [thread], taskIds: [task],
                                    chosenOption: selection, options: options, preview: "A half cent can change the total.")
        var rows = !other && (place == nil || place == .thread(thread) || place == .task(task)) ? [row] : []
        if place == nil || place == .task(task) {
            rows += notes.values.filter { value in
                value.project == target && (place == nil || value.returns.contains { $0.kind == "task" && $0.id == task })
            }.sorted { $0.page.slug < $1.page.slug }.map { value in
                CanvasPageSummary(slug: value.page.slug, title: value.page.frontmatter.title, genre: value.page.frontmatter.genre, status: "draft",
                                  updatedAt: value.page.frontmatter.updatedAt ?? updated, path: value.page.path, digest: value.page.digest, threadIds: [], taskIds: [],
                                  options: [], preview: String(value.page.body.prefix(100)))
            }
        }
        var list = CanvasPageList(project: target, canEdit: true, pages: rows, total: rows.count)
        list.draftScope = owner
        list.genres = true
        return list
    }

    func read(_ id: String, _ name: String, _ head: Bool) throws -> CanvasPageDetail {
        if let note = notes[id + ":" + name] { return note }
        if id == project.id, name == "refunds" {
            var value = CanvasPageDetail(project: project, page: .init(slug: name, path: "docs/pages/refunds.md",
                frontmatter: .init(title: "Refund policy", genre: "note", status: "draft"),
                digest: "refunds", body: "Refund each order using the amount on the receipt."), canEdit: true, options: [], returns: [])
            value.draftScope = owner
            return value
        }
        guard id == project.id, name == slug else { throw CompanionRPCError(code: "not_found", message: "") }
        let body = "See the [[check:482|rounding checks]] for half-cent discounts.\n\n[[run:482|Build]]\n\n[[check:482|Project checks]]\n\n" +
            "[[file:482/3|Checkout.swift]]\n\n[[pr:482|Pull request]]\n\n" + options.map {
            "## Option \($0.key): \($0.title)\n\n\($0.preview ?? "")\n"
        }.joined(separator: "\n") + "\n## Why\n\nThe receipt should match the amount charged.\n\n" +
            "[[live:tasks limit=8]]\n\n[[roadmap:board=global view=list]]"
        let base = CanvasPageBase(state: "ok", body: body.replacingOccurrences(of: "then round once at checkout.", with: "then round."))
        var page = CanvasPageDetail.Page(slug: slug, path: "docs/pages/discounts.md",
            frontmatter: .init(title: title, genre: "ab-decision", status: selection == nil ? "active" : "decided", chosenOption: selection),
            digest: digest, body: editedBody ?? body)
        page.frontmatter.updatedAt = updated
        var value = CanvasPageDetail(project: project, page: page, canEdit: true, options: options, returns: [
            .init(kind: "thread", id: thread, href: "/direct-chats/" + thread, title: "Check the discount helper", visible: true),
            .init(kind: "task", id: task, href: "/t/" + task, title: "Make the refresh cookie strict", visible: true)
        ], base: head ? base : nil)
        value.draftScope = owner
        return value
    }

    func save(_ edit: CanvasPageEdit) throws -> CanvasPageDetail {
        #if DEBUG
        if failSave { failSave = false; throw CanvasPageSaveFailure.reconnect }
        #endif
        if let saved = receipts[edit.idempotencyKey] { return saved }
        let target = edit.project == payments.id ? payments : project
        let key = target.id + ":" + edit.slug
        guard edit.project == target.id, edit.owner == owner,
              (try? read(edit.project, edit.slug, false))?.page.digest == edit.expectedDigest else { throw CanvasPageConflict() }
        if target == project && edit.slug == slug {
            digest = UUID().uuidString
            title = edit.title
            editedBody = edit.body
            updated = Date().ISO8601Format()
        } else {
            let genre = notes[key]?.page.frontmatter.genre ?? edit.genre ?? "note"
            var page = CanvasPageDetail.Page(slug: edit.slug, path: "docs/pages/\(edit.slug).md",
                frontmatter: .init(title: edit.title, genre: genre, status: "draft"), digest: UUID().uuidString, body: edit.body)
            page.frontmatter.updatedAt = Date().ISO8601Format()
            var value = CanvasPageDetail(project: target, page: page, canEdit: true, options: [], returns: notes[key]?.returns ?? [])
            value.draftScope = owner
            notes[key] = value
        }
        let value = try read(edit.project, edit.slug, false)
        receipts[edit.idempotencyKey] = value
        return value
    }

    func choose(_ id: String, _ name: String, _ option: String, _ expected: String, _ key: String) throws -> CanvasPageDetail {
        if let saved = receipts[key] { return saved }
        guard id == project.id, name == slug, expected == digest, options.contains(where: { $0.key == option }) else {
            throw CompanionRPCError(code: "stale", message: "")
        }
        selection = option
        digest = UUID().uuidString
        let result = try read(id, name, false)
        receipts[key] = result
        return result
    }
}

struct DemoCanvasSource: CanvasDataSource {
    private let demoPage = DemoPage()

    func undoReplyPage(_ page: LeadPage) async throws {
        try await demoPage.undo(page)
    }

    func replyPages(_ ids: [Int]) async throws -> LeadPageBatch {
        var cards = LeadPage.examples.filter { ids.contains($0.id) }
        for index in cards.indices {
            if let slug = cards[index].slug {
                let detail = try await demoPage.read("demo-shop", slug, false)
                if cards[index].id == 3 {
                    cards[index].undo = demoPage.editID
                    cards[index].undone = await demoPage.undone
                }
                cards[index].title = detail.page.frontmatter.title
                cards[index].chosenOption = detail.page.frontmatter.chosenOption
                cards[index].options = detail.options
            }
        }
        return LeadPageBatch(cards: cards, canEdit: true)
    }

    func recentPages() async throws -> RecentPages {
        let lists = [await demoPage.list(nil), await demoPage.list(nil, other: true)]
        let projects = zip(lists, [Self.project, Self.other]).map { list, canvas in
            RecentPages.Project(id: list.project.id, name: list.project.name, chat: canvas.id, draftScope: list.draftScope)
        }
        let rows = lists.flatMap { list in
            list.pages.map { ($0.updatedAt, RecentPages.Row(project: list.project.id, slug: $0.slug, title: $0.title, status: $0.status)) }
        }
        return RecentPages(projects: projects, pages: rows.sorted { $0.0 > $1.0 }.map { $0.1 }, truncated: false)
    }

    func pages(canvas: String) async throws -> CanvasPageList { await demoPage.list(nil, other: canvas == Self.other.id) }

    func savePage(_ edit: CanvasPageEdit) async throws -> CanvasPageDetail { try await demoPage.save(edit) }

    func pages(at place: CanvasPagePlace) async throws -> CanvasPageList {
        await demoPage.list(place)
    }

    func page(project: String, slug: String, head: Bool) async throws -> CanvasPageDetail {
        var detail = try await demoPage.read(project, slug, head)
        #if DEBUG
        if slug == "discounts", ProcessInfo.processInfo.arguments.contains("--demo-page-thumbnail-failure") {
            detail.page.frontmatter.genre = "spec"
            detail.canvasProject = Self.project.id
        }
        #endif
        return detail
    }

    func pageBlocks(_ detail: CanvasPageDetail, reference: String) async throws -> PageBlocksReply {
        let current = try await demoPage.read(detail.project.id, detail.page.slug, false)
        guard current.page.digest == detail.page.digest else { throw CompanionRPCError(code: "not_found", message: "") }
        if reference == "capabilities" { return PageBlocksReply(supported: true) }
        let parsed = PageBlock.parse(current.page.body)
        let blocks = try reference.split(separator: ",").map { value -> PageBlocksReply.Block in
            guard let i = Int(value), parsed.indices.contains(i) else { throw PageBlocksReply.Failure.invalid }
            let task = PageBlocksReply.Row(id: CompanionDemoFixtures.decideTask, title: "Make the refresh cookie strict", status: "Needs you")
            let idea = PageBlocksReply.Row(id: "rm-1", title: "Receipt discounts", status: "Next up")
            return .init(index: i, block: parsed[i], rows: [parsed[i].source == .tasks ? task : idea])
        }
        return PageBlocksReply(detail: detail, requested: reference, at: .now, blocks: blocks)
    }

    func pageEvidence(_ detail: CanvasPageDetail, reference: String) async throws -> PageEvidenceReply {
        let current = try await demoPage.read(detail.project.id, detail.page.slug, false)
        guard current.page.digest == detail.page.digest, current.page.slug == "discounts" else {
            throw CompanionRPCError(code: "not_found", message: "")
        }
        let scope = String(repeating: "a", count: 64)
        if reference == "capabilities" { return PageEvidenceReply(scope: scope) }
        let check = PageEvidence(.check, title: "Checks passed", command: "swift test", commit: "12abc34")
        let examples = [
            check,
            PageEvidence(.run, title: "Round discounts at checkout", status: "Build finished",
                         task: CompanionDemoFixtures.decideTask, finishedAt: 1_798_113_600_000, durationSeconds: 720, commit: "12abc34"),
            check,
            PageEvidence(.file, title: "cart/Checkout.swift",
                         lines: [.init(.fold, "@@ -38 +38 @@"), .init(.removed, "round(item)"), .init(.added, "round(total)")],
                         commit: "12abc34"),
            PageEvidence(.pr, title: "example/shop #17", status: "Merged", commit: "12abc34",
                         url: "https://github.com/example/shop/pull/17")
        ]
        guard await demoPage.editedBody == nil,
              let index = examples.indices.first(where: { reference == "\(scope).\($0):0" }) else {
            return PageEvidenceReply(items: [nil])
        }
        return PageEvidenceReply(items: [examples[index]])
    }

    func pageHistory(_ detail: CanvasPageDetail, reference: String) async throws -> CanvasPageHistory {
        let current = try await demoPage.read(detail.project.id, detail.page.slug, false)
        guard current.page.digest == detail.page.digest else { throw CompanionRPCError(code: "not_found", message: "") }
        return CanvasPageHistory.demo(reference)
    }

    func choose(project: String, slug: String, option: String, expectedDigest: String,
                idempotencyKey: String) async throws -> CanvasPageDetail {
        try await demoPage.choose(project, slug, option, expectedDigest, idempotencyKey)
    }

    static let shared = DemoCanvasSource()
    private let pinStore = DemoCanvasPinStore()

    private static let project = CanvasProject(id: "pdemo000000000001", name: "toolroll", hasCanvas: true)
    private static let other = CanvasProject(id: "pdemo000000000002", name: "payments-api", hasCanvas: false)

    private struct Mock {
        let id: String
        let title: String
        let lines: [String]
        let web: Bool
    }

    private static let appScreens: [Mock] = [
        Mock(id: "app:ios/inbox", title: "For you · needs you", lines: ["Approve plan", "Refresh auth tokens", "Review result", "Frame limits"], web: false),
        Mock(id: "app:ios/task-decide", title: "Task · needs you", lines: ["Refresh auth tokens", "Plan · 3 steps", "Approve"], web: false),
        Mock(id: "app:ios/live", title: "Live watch", lines: ["Building", "npm test", "41 passed"], web: false),
        Mock(id: "app:ios/settings", title: "Settings", lines: ["Paired Mac", "Passkey approvals", "Appearance"], web: false),
    ]

    private static let webScreens: [Mock] = [
        Mock(id: "web:work", title: "/work", lines: ["Needs you", "Running", "Done"], web: true),
        Mock(id: "web:t-id-running", title: "/t/[id] running", lines: ["Harden webhook retries", "Step 2 of 4"], web: true),
        Mock(id: "web:settings", title: "/settings", lines: ["Models", "Tools", "Approval"], web: true),
    ]

    private static let capturedAt = ISO8601DateFormatter().string(from: Date().addingTimeInterval(-2 * 3600))

    private static func variant(_ screen: String, _ variant: CanvasVariant, web: Bool) -> CanvasScreenVariant {
        CanvasScreenVariant(variant: variant, key: "demo-\(screen)-\(variant.rawValue)", capturedAt: capturedAt, commit: "8b7e97e5c1",
                            bytes: 120_000, width: web ? 1440 : 1206, height: web ? 900 : 2622, mime: "image/png")
    }

    func projects() async throws -> CanvasProjects {
        try await Task.sleep(for: .milliseconds(120))
        return CanvasProjects(projects: [Self.project, Self.other])
    }

    func listing(project: String) async throws -> CanvasListing {
        try await Task.sleep(for: .milliseconds(150))
        guard project == Self.project.id else {
            if project == Self.other.id { return CanvasListing(project: Self.other, sections: []) }
            throw CompanionRPCError(code: CompanionRPCError.notFound, message: "No such project.")
        }
        let web = Self.webScreens.enumerated().map { index, mock in
            CanvasScreen(id: mock.id, title: mock.title, path: mock.title, variants: [Self.variant(mock.id, .desktop, web: true)],
                         stale: index == 2, pins: mock.id == "web:work" ? 1 : 0)
        }
        let app = Self.appScreens.map { mock in
            CanvasScreen(id: mock.id, title: mock.title, path: "ios/ToolrollCompanion/WorkInboxView.swift",
                         variants: [Self.variant(mock.id, .light, web: false), Self.variant(mock.id, .dark, web: false)],
                         stale: false, pins: mock.id == "app:ios/inbox" ? 2 : 0)
        }
        return CanvasListing(project: Self.project, sections: [
            CanvasSection(id: "web", kind: .web, title: "Web", device: nil, capturedAt: Self.capturedAt, commit: nil, stale: true, screens: web),
            CanvasSection(id: "ios", kind: .app, title: "App · iPhone", device: "iPhone 17 Pro", capturedAt: Self.capturedAt, commit: "8b7e97e5c1", stale: false, screens: app),
        ])
    }

    func pins(project: String, screen: String?) async throws -> CanvasPins {
        try await Task.sleep(for: .milliseconds(100))
        let all = await pinStore.list(screen: screen)
        return CanvasPins(project: Self.project, pins: all, more: false)
    }

    func createPin(project: String, screen: String, variant: CanvasVariant, key: String, idempotencyKey: String, kind: CanvasPinKind, body: String, x: Double, y: Double, createTask: Bool) async throws -> CanvasPinActionResult {
        try await Task.sleep(for: .milliseconds(140))
        return await pinStore.create(screen: screen, variant: variant, key: key, idempotencyKey: idempotencyKey, kind: kind, body: body, x: x, y: y, createTask: createTask)
    }

    func deleteDraft(project: String, pin: String, receipt: String) async throws {
        try await pinStore.deleteDraft(pin, receipt: receipt)
    }

    func createTaskFromPin(project: String, pin: String) async throws -> CanvasPinActionResult {
        try await Task.sleep(for: .milliseconds(140))
        return await pinStore.fileTask(pinId: pin)
    }

    func setPinStatus(project: String, pin: String, status: String) async throws -> CanvasPinActionResult {
        try await Task.sleep(for: .milliseconds(100))
        return await pinStore.setStatus(pinId: pin, status: status)
    }

    func startCapture(project: String, target: String, surface: String?) async throws -> CanvasCaptureResponse {
        try await Task.sleep(for: .milliseconds(450))
        return CanvasCaptureResponse(status: CanvasCaptureStatus(
            project: project, state: .done, progress: "Captured sample screens", capturedCount: 4,
            capabilities: CanvasCaptureCapabilities(web: true, app: ["ios"])
        ))
    }

    func captureStatus(project: String) async throws -> CanvasCaptureResponse {
        CanvasCaptureResponse(status: CanvasCaptureStatus(
            project: project, state: .idle,
            capabilities: CanvasCaptureCapabilities(web: true, app: project == Self.project.id ? ["ios"] : [])
        ))
    }

    func thumbnail(project: String, screen: String, variant: CanvasVariant, key: String?) async throws -> CanvasImageData {
        #if DEBUG
        if screen == "web:work" { try await demoPage.checkThumbnail() }
        #endif
        try await Task.sleep(for: .milliseconds(60))
        return try render(screen: screen, variant: variant, scale: 1)
    }

    func image(project: String, screen: String, variant: CanvasVariant, key: String?) async throws -> CanvasImageData {
        try await Task.sleep(for: .milliseconds(250))
        return try render(screen: screen, variant: variant, scale: 3)
    }

    private func render(screen: String, variant: CanvasVariant, scale: CGFloat) throws -> CanvasImageData {
        guard let mock = (Self.appScreens + Self.webScreens).first(where: { $0.id == screen }) else {
            throw CompanionRPCError(code: CompanionRPCError.notFound, message: "That screen hasn't been captured.")
        }
        let data = DemoCanvasPainter.png(mock: (mock.title, mock.lines, mock.web), dark: variant == .dark, scale: scale)
        return CanvasImageData(key: "demo-\(screen)-\(variant.rawValue)", data: data)
    }
}

/// Draws a plain sample screen: a phone screen or a browser page, in light or dark.
enum DemoCanvasPainter {
    static func png(mock: (title: String, lines: [String], web: Bool), dark: Bool, scale: CGFloat) -> Data {
        let size = mock.web ? CGSize(width: 480, height: 300) : CGSize(width: 134, height: 291.3)
        let format = UIGraphicsImageRendererFormat()
        format.scale = scale
        format.opaque = true
        let paper = dark ? UIColor(white: 0.055, alpha: 1) : UIColor(red: 0.96, green: 0.96, blue: 0.953, alpha: 1)
        let surface = dark ? UIColor(white: 0.095, alpha: 1) : .white
        let ink = dark ? UIColor(white: 0.93, alpha: 1) : UIColor(white: 0.07, alpha: 1)
        let muted = dark ? UIColor(white: 0.63, alpha: 1) : UIColor(white: 0.37, alpha: 1)
        let line = dark ? UIColor(white: 0.17, alpha: 1) : UIColor(white: 0.89, alpha: 1)
        return UIGraphicsImageRenderer(size: size, format: format).pngData { context in
            paper.setFill()
            context.fill(CGRect(origin: .zero, size: size))
            let titleFont = UIFont.systemFont(ofSize: mock.web ? 15 : 10, weight: .semibold)
            let bodyFont = UIFont.systemFont(ofSize: mock.web ? 10 : 7, weight: .regular)
            var y: CGFloat
            var x: CGFloat
            if mock.web {
                surface.setFill()
                context.fill(CGRect(x: 0, y: 0, width: 110, height: size.height))
                line.setFill()
                context.fill(CGRect(x: 110, y: 0, width: 1, height: size.height))
                for (index, word) in ["For you", "Lead", "Threads", "Roadmap"].enumerated() {
                    (word as NSString).draw(at: CGPoint(x: 16, y: 22 + CGFloat(index) * 20), withAttributes: [.font: bodyFont, .foregroundColor: index == 0 ? ink : muted])
                }
                x = 130
                y = 22
            } else {
                ("9:41" as NSString).draw(at: CGPoint(x: 14, y: 6), withAttributes: [.font: UIFont.systemFont(ofSize: 6, weight: .semibold), .foregroundColor: ink])
                x = 10
                y = 26
            }
            (mock.title as NSString).draw(at: CGPoint(x: x, y: y), withAttributes: [.font: titleFont, .foregroundColor: ink])
            y += mock.web ? 30 : 20
            let width = size.width - x - (mock.web ? 20 : 10)
            for (index, text) in mock.lines.enumerated() {
                let card = CGRect(x: x, y: y, width: width, height: mock.web ? 40 : 30)
                let path = UIBezierPath(roundedRect: card, cornerRadius: mock.web ? 8 : 6)
                surface.setFill()
                path.fill()
                line.setStroke()
                path.lineWidth = 0.5
                path.stroke()
                if index == 0 {
                    let chip = UIBezierPath(roundedRect: CGRect(x: card.minX + 6, y: card.minY + 6, width: mock.web ? 60 : 34, height: mock.web ? 12 : 8), cornerRadius: 3)
                    ink.setFill()
                    chip.fill()
                }
                (text as NSString).draw(at: CGPoint(x: card.minX + 6, y: card.minY + (mock.web ? 21 : 16)), withAttributes: [.font: bodyFont, .foregroundColor: index == 0 ? ink : muted])
                y += card.height + (mock.web ? 10 : 7)
            }
        }
    }
}
