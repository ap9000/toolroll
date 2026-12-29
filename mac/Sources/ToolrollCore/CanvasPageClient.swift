import Foundation
import ToolrollShared

public enum CanvasPageScope: Hashable, Sendable {
    case thread(String), task(String), repo(String), project(String)

    var field: (String, String) {
        switch self {
        case .thread(let id): ("thread", id)
        case .task(let id): ("task", id)
        case .repo(let path): ("repo", path)
        case .project(let id): ("project", id)
        }
    }

    public var destination: String? {
        switch self {
        case .thread: "thread"
        case .task: "task"
        default: nil
        }
    }
}

extension ToolrollClient {
    public static func validPageName(_ name: String) -> Bool {
        name.utf8.count <= 80 && name.wholeMatch(of: /[a-z0-9](?:[a-z0-9-]*[a-z0-9])?/) != nil
    }

    private static func pagesPath(_ name: String? = nil, scope: CanvasPageScope? = nil, head: Bool = false) throws -> String {
        var path = "/engine/canvas/pages"
        if let name {
            guard validPageName(name) else { throw ToolrollClientError.refused("Invalid page name.") }
            path += "/" + name
        }
        if let scope {
            var query = URLComponents()
            query.queryItems = [.init(name: scope.field.0, value: scope.field.1)]
            if head { query.queryItems?.append(.init(name: "base", value: "head")) }
            path += "?" + (query.percentEncodedQuery ?? "").replacingOccurrences(of: "+", with: "%2B")
        }
        return path
    }

    public func replyPages(_ ids: [Int]) async throws -> LeadPageBatch {
        let query = ids.map(String.init).joined(separator: ",")
        return try await send(makeRequest(path: "/engine/canvas/pages?replies=" + query), as: LeadPageBatch.self)
    }

    public func undoReplyPage(_ page: LeadPage) async throws {
        guard let slug = page.slug, var fields = page.undoFields else { throw CanvasPageSaveFailure.readOnly }
        if case .localSession(let credentials) = transport { fields["csrf"] = credentials.csrf }
        let request = try makeRequest(path: Self.pagesPath(slug), method: "POST",
                                      body: JSONSerialization.data(withJSONObject: fields), includeMutationKey: true)
        let result = try await send(request, as: LeadPage.UndoReceipt.self, allowRedirects: false,
                                    conflictError: { code, _ in
            if code == "stale" { return CanvasPageConflict() }
            return CanvasPageSaveFailure.reconnect
        }, preserveForbidden: true)
        guard result.undone else { throw CanvasPageSaveFailure.reconnect }
    }

    public func canvasPages(_ scope: CanvasPageScope) async throws -> CanvasPageList {
        try await send(makeRequest(path: Self.pagesPath(scope: scope)), as: CanvasPageList.self)
    }

    public func canvasPage(_ name: String, in scope: CanvasPageScope, head: Bool = false) async throws -> CanvasPageDetail {
        let path = try Self.pagesPath(name, scope: scope, head: head)
        let result = try await send(makeRequest(path: path), as: CanvasPageDetail.self)
        guard result.page.slug == name else { throw ToolrollClientError.refused("Couldn’t read this page.") }
        return result
    }

    public func canvasPageEvidence(_ detail: CanvasPageDetail, reference: String) async throws -> PageEvidenceReply {
        guard detail.page.digest.wholeMatch(of: /[a-f0-9]{64}/) != nil,
              reference.wholeMatch(of: /capabilities|[a-f0-9]{64}\.[1-3]?[0-9]:[0-9]{1,4}/) != nil else {
            throw ToolrollClientError.refused("This item is unavailable.")
        }
        return try await pageRead(detail, field: "evidence", reference: reference)
    }

    public func canvasPageApp(_ detail: CanvasPageDetail) async throws -> CanvasPageApp {
        guard detail.page.digest.wholeMatch(of: /[a-f0-9]{64}/) != nil else { throw CanvasPageConflict() }
        let reply: CanvasPageApp.Reply = try await pageRead(detail, field: "app", reference: "1")
        return try CanvasPageApp(reply, for: detail)
    }

    public func canvasPageBlocks(_ detail: CanvasPageDetail, reference: String) async throws -> PageBlocksReply {
        guard detail.page.digest.wholeMatch(of: /[a-f0-9]{64}/) != nil,
              reference.wholeMatch(of: /capabilities|(?:dashboard:)?[0-5](?:,[0-5]){0,5}/) != nil
        else { throw PageBlocksReply.Failure.invalid }
        guard transport.isLocalSession else { return PageBlocksReply(supported: false) }
        do { return try await pageRead(detail, field: "blocks", reference: reference) }
        catch ToolrollClientError.httpStatus(404, _),
              ToolrollClientError.httpStatus(400, _) where reference == "capabilities" {
            return PageBlocksReply(supported: false)
        }
    }

    private func pageRead<T: Decodable>(_ detail: CanvasPageDetail, field: String, reference: String) async throws -> T {
        let path = try Self.pagesPath(detail.page.slug, scope: .project(detail.project.id))
        var request = try makeRequest(path: path + "&digest=" + detail.page.digest + "&" + field + "=" + reference)
        request.cachePolicy = .reloadIgnoringLocalCacheData
        return try await send(request, as: T.self, allowRedirects: false, preserveForbidden: true)
    }

    public func canvasPageHistory(_ detail: CanvasPageDetail, reference: String) async throws -> CanvasPageHistory {
        guard detail.page.digest.wholeMatch(of: /[a-f0-9]{64}/) != nil,
              reference.wholeMatch(of: /list|[vn][a-f0-9]{48}/) != nil else {
            throw CanvasPageHistory.Failure("invalid")
        }
        if reference == "list" {
            struct Support: Decodable { let state: String? }
            let result: Support = try await pageRead(detail, field: "history", reference: "capabilities")
            guard result.state == "supported" else { throw CanvasPageHistory.Failure("unsupported") }
            try Task.checkCancellation()
        }
        return try await pageRead(detail, field: "history", reference: reference)
    }

    public func saveCanvasPage(_ edit: CanvasPageEdit) async throws -> CanvasPageDetail {
        var fields = edit.fields
        fields["idempotencyKey"] = edit.idempotencyKey
        let creating = edit.expectedDigest == nil
        if creating { fields["slug"] = edit.slug }
        fields["rationale"] = creating ? "Created in Canvas." : "Edited in Canvas."
        if case .localSession(let credentials) = transport { fields["csrf"] = credentials.csrf }
        let request = try makeRequest(path: Self.pagesPath(creating ? nil : edit.slug), method: "POST",
                                      body: JSONSerialization.data(withJSONObject: fields), includeMutationKey: true)
        do {
            return try await send(request, as: CanvasPageDetail.self, allowRedirects: false, conflictError: { code, _ in
                switch code {
                case "stale", "exists": CanvasPageConflict()
                case "pages-folder": CanvasPageSaveFailure.folder
                case "different-edit": CanvasPageSaveFailure.differentEdit
                default: CanvasPageSaveFailure.reconnect
                }
            }, preserveForbidden: true)
        } catch ToolrollClientError.httpStatus(413, _) { throw CanvasPageSaveFailure.tooLarge }
        catch ToolrollClientError.httpStatus(403, _) { throw CanvasPageSaveFailure.readOnly }
    }

    public func chooseCanvasPage(_ detail: CanvasPageDetail, option: String) async throws -> CanvasPageDetail {
        guard detail.canEdit == true, detail.options.contains(where: { $0.key == option }),
              !detail.page.digest.isEmpty else { throw ToolrollClientError.refused("Check the page before applying.") }
        var fields = ["project": detail.project.id, "chosenOption": option, "status": "decided",
                      "expectedDigest": detail.page.digest, "rationale": "Chose option \(option) in Canvas."]
        if case .localSession(let credentials) = transport { fields["csrf"] = credentials.csrf }
        let request = try makeRequest(path: Self.pagesPath(detail.page.slug), method: "POST",
                                      body: JSONSerialization.data(withJSONObject: fields), includeMutationKey: true)
        var saved = try await send(request, as: CanvasPageDetail.self, allowRedirects: false, conflictError: { code, message in
            code == "stale" ? ToolrollClientError.httpStatus(409, message) : ToolrollClientError.refused(message)
        })
        guard saved.page.slug == detail.page.slug, saved.project.id == detail.project.id,
              saved.page.frontmatter.chosenOption == option, saved.page.frontmatter.status == "decided"
        else { throw ToolrollClientError.refused("Couldn’t confirm the choice.") }
        saved.canEdit = saved.canEdit ?? detail.canEdit
        return saved
    }

    public static func canvasPageLink(origin: String, slug: String, project: String, option: String?) throws -> URL {
        let base = try normalizedOrigin(origin)
        var url = URLComponents()
        url.scheme = base.scheme
        url.host = base.host
        url.port = base.port
        url.path = "/canvas/" + slug
        url.queryItems = [.init(name: "project", value: project)]
        if let option { url.queryItems?.append(.init(name: "option", value: option)) }
        guard validPageName(slug), project.wholeMatch(of: /[a-zA-Z0-9_-]+/) != nil,
              option == nil || option?.wholeMatch(of: /[A-Z]/) != nil, let link = url.url
        else { throw ToolrollClientError.refused("Couldn’t copy this link.") }
        return link
    }
}

public enum CanvasPagePresentation: Equatable, Sendable {
    case closed, split, focus

    public mutating func escape(menuOpen: Bool) -> Bool {
        guard !menuOpen, self != .closed else { return false }
        self = self == .focus ? .split : .closed
        return true
    }
}

public extension ComposerDraft {
    mutating func appendCanvasLine(_ line: String) {
        cancelQueue()
        text += (text.isEmpty || text.hasSuffix("\n") ? "" : "\n") + line
    }
}

extension ToolrollClient {
    public func pageCaptures(project: String) async throws -> [(caption: String, path: String)] {
        struct ListReply: Decodable {
            struct Row: Decodable { let kind, id: String }
            let items: [Row]
            let indexState: String?
        }
        struct ItemReply: Decodable {
            struct Detail: Decodable { let listing: CanvasListing }
            let detail: Detail
        }
        guard project.wholeMatch(of: /[a-f0-9]{64}/) != nil else { throw CanvasImageError.malformed }
        let root = "/engine/library/items"
        let list = try await send(makeRequest(path: root + "?kind=canvas&project=" + project), as: ListReply.self, allowRedirects: false)
        guard let item = list.items.first(where: { $0.kind == "canvas" }) else {
            if list.indexState != nil { throw ToolrollClientError.refused("The library isn’t ready yet.") }
            return []
        }
        guard item.id.wholeMatch(of: /[a-zA-Z0-9_-]{1,100}/) != nil else { throw CanvasImageError.malformed }
        let path = root + "/" + item.id
        let reply = try await send(makeRequest(path: path), as: ItemReply.self, allowRedirects: false)
        return reply.detail.listing.sections.flatMap(\.screens).flatMap { screen in
            screen.variants.map { entry in
                var url = URLComponents()
                url.path = path + "/image"
                url.queryItems = [.init(name: "screen", value: screen.id), .init(name: "variant", value: entry.variant.rawValue),
                                  .init(name: "key", value: entry.key)]
                return (screen.title + " · " + entry.variant.label, url.string!)
            }
        }
    }
}
