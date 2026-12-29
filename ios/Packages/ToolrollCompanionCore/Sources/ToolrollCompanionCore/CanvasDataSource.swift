import Foundation

extension CompanionRPCError {
    public var invalidatesCanvasPage: Bool { [Self.standingRevoked, "not_found", Self.routeNotAllowed].contains(code) }
}

public enum CanvasPagePlace: Hashable, Sendable {
    case thread(String), task(String)

    public var id: String {
        switch self {
        case .thread(let id), .task(let id): id
        }
    }

    public var kind: String {
        switch self {
        case .thread: "thread"
        case .task: "task"
        }
    }
}

/// Claim the document synchronously before presenting the editor or starting a save.
public enum PageActivity: Sendable {
    case reading, ticking, writing

    public mutating func begin(_ next: Self) -> Bool {
        guard self == .reading else { return false }
        self = next
        return true
    }
}

public struct RecentPages: Decodable, Sendable {
    public static func available(terminal: Bool, offline: Bool, features: [String]?) -> Bool {
        !terminal && (offline || features == nil || CanvasFeature.supportsPages(features))
    }

    public static func lostAccess(_ error: Error) -> Bool {
        let code = (error as? CompanionRPCError)?.code
        return code == CompanionRPCError.notFound || code == CompanionRPCError.routeNotAllowed ||
            CompanionConnectionPolicy.verdict(for: error).dropsSnapshot
    }

    public struct Project: Decodable, Sendable, Identifiable {
        public let id, name: String
        public let chat, draftScope: String?

        public init(id: String, name: String, chat: String?, draftScope: String?) {
            self.id = id
            self.name = name
            self.chat = chat
            self.draftScope = draftScope
        }
    }

    public struct Row: Decodable, Sendable, Identifiable, Equatable {
        public let project, slug, title: String
        public let status: String?
        public var id: String { project + ":" + slug }

        public init(project: String, slug: String, title: String, status: String? = nil) {
            self.project = project
            self.slug = slug
            self.title = title
            self.status = status
        }
    }

    public let projects: [Project]
    public let pages: [Row]
    public let truncated: Bool

    public init(projects: [Project], pages: [Row], truncated: Bool) {
        self.projects = projects
        self.pages = pages
        self.truncated = truncated
    }

    public var availableStatuses: [String] {
        Set(pages.compactMap(\.status)).sorted()
    }

    public func filtered(query: String, project: String?, status: String?) -> [Row] {
        let names = projects.reduce(into: [String: String]()) { $0[$1.id] = $1.name }
        return pages.filter { row in
            if let project, row.project != project { return false }
            if let status, row.status?.lowercased() != status.lowercased() { return false }
            if query.isEmpty { return true }
            return row.title.localizedStandardContains(query) ||
                names[row.project]?.localizedStandardContains(query) == true
        }
    }
}

/// Where the Canvas comes from: the Mac (RPCs, src/companion/canvas.ts) or the built-in demo.
public protocol CanvasDataSource: Sendable {
    func recentPages() async throws -> RecentPages
    func replyPages(_ ids: [Int]) async throws -> LeadPageBatch
    func undoReplyPage(_ page: LeadPage) async throws
    func pages(canvas: String) async throws -> CanvasPageList
    func savePage(_ edit: CanvasPageEdit) async throws -> CanvasPageDetail
    func pages(at place: CanvasPagePlace) async throws -> CanvasPageList
    func page(project: String, slug: String, head: Bool) async throws -> CanvasPageDetail
    func pageApp(_ detail: CanvasPageDetail) async throws -> CanvasPageApp
    func pageBlocks(_ detail: CanvasPageDetail, reference: String) async throws -> PageBlocksReply
    func pageEvidence(_ detail: CanvasPageDetail, reference: String) async throws -> PageEvidenceReply
    func pageHistory(_ detail: CanvasPageDetail, reference: String) async throws -> CanvasPageHistory
    func choose(project: String, slug: String, option: String, expectedDigest: String, idempotencyKey: String) async throws -> CanvasPageDetail
    func projects() async throws -> CanvasProjects
    func listing(project: String) async throws -> CanvasListing
    func pins(project: String, screen: String?) async throws -> CanvasPins
    /// A small image of the capture the listing named (`key`).
    func thumbnail(project: String, screen: String, variant: CanvasVariant, key: String?) async throws -> CanvasImageData
    /// The whole capture, read in pieces and checked against the Mac's digest.
    func image(project: String, screen: String, variant: CanvasVariant, key: String?) async throws -> CanvasImageData
    /// Drops a pin on a specific capture. Retries of this draft use the same key (`canvas.v3`).
    func createPin(project: String, screen: String, variant: CanvasVariant, key: String, idempotencyKey: String, kind: CanvasPinKind, body: String, x: Double, y: Double, createTask: Bool) async throws -> CanvasPinActionResult
    /// Files a planned task from an existing open pin (`canvas.v2`).
    func createTaskFromPin(project: String, pin: String) async throws -> CanvasPinActionResult
    /// Marks a pin addressed (done) or reopens it (`canvas.v2`).
    func setPinStatus(project: String, pin: String, status: String) async throws -> CanvasPinActionResult
    func deleteDraft(project: String, pin: String, receipt: String) async throws
    /// Starts a remote Canvas screen capture on the Mac (`canvas.v2`).
    func startCapture(project: String, target: String, surface: String?) async throws -> CanvasCaptureResponse
    /// Reads the current remote Canvas capture status & project capabilities (`canvas.v2`).
    func captureStatus(project: String) async throws -> CanvasCaptureResponse
}

public extension CanvasDataSource {
    func deleteDraft(project: String, pin: String, receipt: String) async throws {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Update Toolroll on your Mac to delete drafts.")
    }

    func pageApp(_ detail: CanvasPageDetail) async throws -> CanvasPageApp { throw CanvasPageSaveFailure.reconnect }
    func undoReplyPage(_ page: LeadPage) async throws { throw CanvasPageSaveFailure.reconnect }
    func replyPages(_ ids: [Int]) async throws -> LeadPageBatch { throw CanvasPageSaveFailure.reconnect }

    func createPin(project: String, screen: String, variant: CanvasVariant, key: String, idempotencyKey: String, kind: CanvasPinKind, body: String, x: Double, y: Double, createTask: Bool) async throws -> CanvasPinActionResult {
        throw CompanionRPCError(code: CompanionRPCError.routeNotAllowed, message: "Update Toolroll on your Mac to drop Canvas pins.")
    }

    func createTaskFromPin(project: String, pin: String) async throws -> CanvasPinActionResult {
        throw CompanionRPCError(code: CompanionRPCError.routeNotAllowed, message: "Update Toolroll on your Mac to create tasks from Canvas pins.")
    }

    func setPinStatus(project: String, pin: String, status: String) async throws -> CanvasPinActionResult {
        throw CompanionRPCError(code: CompanionRPCError.routeNotAllowed, message: "Update Toolroll on your Mac to update Canvas pins.")
    }

    func startCapture(project: String, target: String, surface: String?) async throws -> CanvasCaptureResponse {
        throw CompanionRPCError(code: CompanionRPCError.routeNotAllowed, message: "Update Toolroll on your Mac to capture Canvas screens remotely.")
    }

    func captureStatus(project: String) async throws -> CanvasCaptureResponse {
        throw CompanionRPCError(code: CompanionRPCError.routeNotAllowed, message: "Update Toolroll on your Mac to check Canvas capture status.")
    }
}

// MARK: - Live

public struct LiveCanvasSource: CanvasDataSource {
    private let client: CompanionRelayClient

    public init(client: CompanionRelayClient) {
        self.client = client
    }

    private struct NoParams: Encodable, Sendable {}

    private struct ProjectParams: Encodable, Sendable {
        let project: String
    }

    private struct PinParams: Encodable, Sendable {
        let project: String
        let screen: String?
    }

    struct ScreenParams: Encodable, Sendable {
        let project: String
        let screen: String
        let variant: String
        let key: String?
    }

    struct PieceParams: Encodable, Sendable {
        let project: String
        let screen: String
        let variant: String
        let offset: Int
        let length: Int
        let key: String?
    }

    public func recentPages() async throws -> RecentPages {
        try await client.call("canvas.pages.list", params: ["recent": true])
    }

    public func undoReplyPage(_ page: LeadPage) async throws {
        guard let slug = page.slug, var fields = page.undoFields else { throw CanvasPageSaveFailure.readOnly }
        fields["slug"] = slug
        fields["operation"] = "undo"
        fields["idempotencyKey"] = page.undo
        do {
            let result: LeadPage.UndoReceipt = try await client.call("canvas.page.choose", params: fields)
            guard result.undone else { throw CanvasPageSaveFailure.reconnect }
        } catch let error as CompanionRPCError where error.code == "stale" { throw CanvasPageConflict() }
    }

    public func replyPages(_ ids: [Int]) async throws -> LeadPageBatch {
        try await client.call("canvas.pages.list", params: ["replies": ids.map(String.init).joined(separator: ",")])
    }

    public func pages(canvas: String) async throws -> CanvasPageList {
        try await client.call("canvas.pages.list", params: ["canvas": canvas])
    }

    public func savePage(_ edit: CanvasPageEdit) async throws -> CanvasPageDetail {
        var fields = edit.fields
        fields["operation"] = edit.expectedDigest == nil ? "create" : "update"
        fields["slug"] = edit.slug
        fields["idempotencyKey"] = edit.idempotencyKey
        do {
            return try await client.call("canvas.page.choose", params: fields)
        } catch let error as CompanionRPCError where error.code == "stale" { throw CanvasPageConflict() }
    }

    public func pages(at place: CanvasPagePlace) async throws -> CanvasPageList {
        try await client.call("canvas.pages.list", params: [place.kind: place.id])
    }

    public func page(project: String, slug: String, head: Bool) async throws -> CanvasPageDetail {
        var params = ["project": project, "slug": slug]
        if head { params["base"] = "head" }
        return try await client.call("canvas.page.read", params: params)
    }

    private func pageRead<T: Decodable & Sendable>(_ detail: CanvasPageDetail, field: String, reference: String) async throws -> T {
        try await client.call("canvas.page.read", params: ["project": detail.project.id, "slug": detail.page.slug,
                                                           field: reference, "digest": detail.page.digest])
    }

    public func pageApp(_ detail: CanvasPageDetail) async throws -> CanvasPageApp {
        let reply: CanvasPageApp.Reply = try await pageRead(detail, field: "app", reference: "1")
        return try CanvasPageApp(reply, for: detail)
    }

    public func pageBlocks(_ detail: CanvasPageDetail, reference: String) async throws -> PageBlocksReply {
        do { return try await pageRead(detail, field: "blocks", reference: reference) }
        catch let error as CompanionRPCError where reference == "capabilities" &&
            ["invalid_params", CompanionRPCError.routeNotAllowed, CompanionRPCError.unsupported].contains(error.code) {
            return PageBlocksReply(supported: false)
        }
    }

    public func pageEvidence(_ detail: CanvasPageDetail, reference: String) async throws -> PageEvidenceReply {
        try await pageRead(detail, field: "evidence", reference: reference)
    }

    public func pageHistory(_ detail: CanvasPageDetail, reference: String) async throws -> CanvasPageHistory {
        try await pageRead(detail, field: "history", reference: reference)
    }

    public func choose(project: String, slug: String, option: String, expectedDigest: String,
                       idempotencyKey: String) async throws -> CanvasPageDetail {
        try await client.call("canvas.page.choose", params: ["project": project, "slug": slug, "option": option,
                              "expectedDigest": expectedDigest, "idempotencyKey": idempotencyKey])
    }

    public func projects() async throws -> CanvasProjects {
        try await client.call("canvas.projects", params: NoParams())
    }

    public func listing(project: String) async throws -> CanvasListing {
        try await client.call("canvas.list", params: ProjectParams(project: project))
    }

    public func pins(project: String, screen: String?) async throws -> CanvasPins {
        try await client.call("canvas.pins", params: PinParams(project: project, screen: screen))
    }

    public func thumbnail(project: String, screen: String, variant: CanvasVariant, key: String?) async throws -> CanvasImageData {
        let thumb: CanvasThumb = try await client.call("canvas.screen.thumb", params: ScreenParams(project: project, screen: screen, variant: variant.rawValue, key: key))
        guard let data = Data(base64Encoded: thumb.data), CanvasImageData.isImage(data) else { throw CanvasImageError.malformed }
        return CanvasImageData(key: thumb.key, data: data)
    }

    struct CreatePinParams: Encodable, Sendable {
        let version = 3
        let project: String
        let screen: String
        let variant: String
        let key: String
        let idempotencyKey: String
        let kind: String
        let body: String
        let x: Double
        let y: Double
        let createTask: Bool
    }

    struct PinTaskParams: Encodable, Sendable {
        let project: String
        let pin: String
    }

    struct PinStatusParams: Encodable, Sendable {
        let project: String
        let pin: String
        let status: String
    }

    public func createPin(project: String, screen: String, variant: CanvasVariant, key: String, idempotencyKey: String, kind: CanvasPinKind, body: String, x: Double, y: Double, createTask: Bool) async throws -> CanvasPinActionResult {
        guard kind == .change || kind == .comment || (kind == .options && !createTask) else {
            throw CompanionRPCError(code: CompanionRPCError.routeNotAllowed, message: "Request options from Canvas on your Mac.")
        }
        return try await client.call("canvas.pin.create", params: CreatePinParams(
            project: project, screen: screen, variant: variant.rawValue, key: key,
            idempotencyKey: idempotencyKey, kind: kind.rawValue, body: body, x: x, y: y, createTask: createTask
        ))
    }

    public func createTaskFromPin(project: String, pin: String) async throws -> CanvasPinActionResult {
        try await client.call("canvas.pin.task", params: PinTaskParams(project: project, pin: pin))
    }

    struct CaptureStartParams: Encodable, Sendable {
        let fullResolution: Bool?
        let project: String
        let target: String
        let surface: String?
    }

    public func deleteDraft(project: String, pin: String, receipt: String) async throws {
        struct Result: Decodable, Sendable { let discarded: String }
        let result: Result = try await client.call("canvas.pin.status", params: [
            "project": project, "pin": pin, "status": "discard", "idempotencyKey": receipt
        ])
        guard result.discarded == pin else {
            throw CompanionRPCError(code: CompanionRPCError.invalidResponse, message: "Couldn’t confirm deletion.")
        }
    }

    public func setPinStatus(project: String, pin: String, status: String) async throws -> CanvasPinActionResult {
        try await client.call("canvas.pin.status", params: PinStatusParams(project: project, pin: pin, status: status))
    }

    public func startCapture(project: String, target: String, surface: String?) async throws -> CanvasCaptureResponse {
        try await client.call("canvas.capture.start", params: CaptureStartParams(fullResolution: UserDefaults.standard.bool(forKey: "toolroll.fullResolution") ? true : nil, project: project, target: target, surface: surface))
    }

    public func captureStatus(project: String) async throws -> CanvasCaptureResponse {
        try await client.call("canvas.capture.status", params: ProjectParams(project: project))
    }

    public func image(project: String, screen: String, variant: CanvasVariant, key: String?) async throws -> CanvasImageData {
        try await Self.assemble(key: key) { offset, pieceKey in
            try await client.call(
                "canvas.screen.image",
                params: PieceParams(project: project, screen: screen, variant: variant.rawValue, offset: offset,
                                    length: CanvasImageAssembler.pieceBytes, key: pieceKey),
                as: CanvasImagePiece.self
            )
        }
    }

    /// Reads pieces one after another (one stream at a time, inside the phone's 1 MiB budget) until the capture is whole.
    /// Every piece after the first names the capture the first one started, so a newer capture is never spliced in.
    static func assemble(key: String?, read: (Int, String?) async throws -> CanvasImagePiece) async throws -> CanvasImageData {
        var assembler = CanvasImageAssembler()
        repeat {
            try Task.checkCancellation()
            let piece = try await read(assembler.nextOffset, assembler.key ?? key)
            try assembler.add(piece)
            if piece.length == 0 { break }
        } while !assembler.isComplete
        return try assembler.finish()
    }
}

public extension CanvasCaptureCapabilities {
    var canStart: Bool { web || !app.isEmpty }

    func permits(_ kind: CanvasSectionKind, id: String) -> Bool {
        switch kind {
        case .web: web
        case .app: app.contains(id)
        case .other: false
        }
    }
}
