import Foundation
import ToolrollShared

public enum RoadmapPatchValue<T: Sendable & Equatable>: Sendable, Equatable {
    case unchanged
    case clear
    case set(T)
}

public struct RoadmapBoardQuery: Sendable, Equatable {
    public var boardId: String
    public var repo: String?
    public var q: String?
    public var includeArchived: Bool
    public var limit: Int?
    public var columns: [String]
    public var priorities: [Int]
    public var whereLabels: [String]
    public var provenances: [String]
    public var actor: String?
    public var createdVia: [String]
    public var schemas: [String]
    public var blocked: String?
    public var hasSubItems: Bool
    public var due: String?
    public var hasLinks: String?
    public var groupBy: String
    public var groupLabelKey: String
    public var sort: String
    public var orderCompletedByRecency: Bool
    public var showCompleted: String
    public var showSubItems: Bool
    public var showEmptyGroups: Bool

    public init(
        boardId: String = "global",
        repo: String? = nil,
        q: String? = nil,
        includeArchived: Bool = false,
        limit: Int? = nil,
        columns: [String] = [],
        priorities: [Int] = [],
        whereLabels: [String] = [],
        provenances: [String] = [],
        actor: String? = nil,
        createdVia: [String] = [],
        schemas: [String] = [],
        blocked: String? = nil,
        hasSubItems: Bool = false,
        due: String? = nil,
        hasLinks: String? = nil,
        groupBy: String = "column",
        groupLabelKey: String = "area",
        sort: String = "manual",
        orderCompletedByRecency: Bool = false,
        showCompleted: String = "all",
        showSubItems: Bool = true,
        showEmptyGroups: Bool = true
    ) {
        self.boardId = boardId
        self.repo = repo
        self.q = q
        self.includeArchived = includeArchived
        self.limit = limit
        self.columns = columns
        self.priorities = priorities
        self.whereLabels = whereLabels
        self.provenances = provenances
        self.actor = actor
        self.createdVia = createdVia
        self.schemas = schemas
        self.blocked = blocked
        self.hasSubItems = hasSubItems
        self.due = due
        self.hasLinks = hasLinks
        self.groupBy = groupBy
        self.groupLabelKey = groupLabelKey
        self.sort = sort
        self.orderCompletedByRecency = orderCompletedByRecency
        self.showCompleted = showCompleted
        self.showSubItems = showSubItems
        self.showEmptyGroups = showEmptyGroups
    }

    public func queryItems() -> [URLQueryItem] {
        var items: [URLQueryItem] = []
        if !boardId.isEmpty && boardId != "global" {
            items.append(URLQueryItem(name: "board", value: boardId))
        }
        if let repo, !repo.isEmpty {
            items.append(URLQueryItem(name: "project", value: repo))
        }
        if let q, !q.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            items.append(URLQueryItem(name: "q", value: q.trimmingCharacters(in: .whitespacesAndNewlines)))
        }
        if includeArchived {
            items.append(URLQueryItem(name: "archived", value: "1"))
        }
        if let limit, limit > 0 {
            items.append(URLQueryItem(name: "limit", value: String(limit)))
        }
        if !columns.isEmpty {
            items.append(URLQueryItem(name: "column", value: columns.joined(separator: ",")))
        }
        if !priorities.isEmpty {
            items.append(URLQueryItem(name: "priority", value: priorities.map(String.init).joined(separator: ",")))
        }
        for label in whereLabels where !label.isEmpty {
            items.append(URLQueryItem(name: "where", value: label))
        }
        if !provenances.isEmpty {
            items.append(URLQueryItem(name: "provenance", value: provenances.joined(separator: ",")))
        }
        if let actor, !actor.isEmpty {
            items.append(URLQueryItem(name: "actor", value: actor))
        }
        if !createdVia.isEmpty {
            items.append(URLQueryItem(name: "createdVia", value: createdVia.joined(separator: ",")))
        }
        if !schemas.isEmpty {
            items.append(URLQueryItem(name: "schema", value: schemas.joined(separator: ",")))
        }
        if let blocked, !blocked.isEmpty {
            items.append(URLQueryItem(name: "blocked", value: blocked))
        }
        if hasSubItems {
            items.append(URLQueryItem(name: "hasSubItems", value: "1"))
        }
        if let due, !due.isEmpty {
            items.append(URLQueryItem(name: "due", value: due))
        }
        if let hasLinks, !hasLinks.isEmpty {
            items.append(URLQueryItem(name: "hasLinks", value: hasLinks))
        }
        if groupBy != "column" {
            items.append(URLQueryItem(name: "groupBy", value: groupBy))
        }
        if groupBy == "label" && !groupLabelKey.isEmpty && groupLabelKey != "area" {
            items.append(URLQueryItem(name: "groupLabelKey", value: groupLabelKey))
        }
        if sort != "manual" {
            items.append(URLQueryItem(name: "sort", value: sort))
        }
        if orderCompletedByRecency {
            items.append(URLQueryItem(name: "orderCompletedByRecency", value: "1"))
        }
        if showCompleted == "hide" {
            items.append(URLQueryItem(name: "showCompleted", value: "hide"))
        }
        if !showSubItems {
            items.append(URLQueryItem(name: "showSubItems", value: "0"))
        }
        if !showEmptyGroups {
            items.append(URLQueryItem(name: "showEmptyGroups", value: "0"))
        }
        return items
    }

    public func encodedPath(_ basePath: String, extra: [URLQueryItem] = []) -> String {
        let all = queryItems() + extra
        guard !all.isEmpty else { return basePath }
        var comps = URLComponents()
        comps.path = basePath
        comps.queryItems = all
        return comps.string ?? basePath
    }
}

public struct DecideExecutionResult: Sendable, Equatable {
    public let ok: Bool
    public let message: String
    public let openedTaskId: String?
    public let needsCardOpen: Bool

    public init(ok: Bool, message: String, openedTaskId: String? = nil, needsCardOpen: Bool = false) {
        self.ok = ok
        self.message = message
        self.openedTaskId = openedTaskId
        self.needsCardOpen = needsCardOpen
    }
}

extension ToolrollClient {
    private static func roadmapPathComponent(_ raw: String) -> String {
        raw.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? raw
    }

    private func encodeJSON<T: Encodable>(_ value: T) throws -> Data {
        try JSONEncoder().encode(value)
    }

    public func fetchRoadmapBoard(query: RoadmapBoardQuery = RoadmapBoardQuery()) async throws -> RoadmapBoardResponse {
        let path = query.encodedPath("/engine/roadmap")
        let req = try makeRequest(path: path)
        return try await send(req, as: RoadmapBoardResponse.self)
    }

    public func fetchRoadmapColumnPage(
        columnId: String,
        groupKey: String? = nil,
        query: RoadmapBoardQuery = RoadmapBoardQuery(),
        cursor: String? = nil
    ) async throws -> RoadmapColumnPageResponse {
        var extra: [URLQueryItem] = []
        if let cursor, !cursor.isEmpty {
            extra.append(URLQueryItem(name: "cursor", value: cursor))
        }
        if let groupKey, !groupKey.isEmpty {
            extra.append(URLQueryItem(name: "groupKey", value: groupKey))
        }
        let segment = groupKey != nil ? "_group" : Self.roadmapPathComponent(columnId)
        let path = query.encodedPath("/engine/roadmap/column/\(segment)", extra: extra)
        let req = try makeRequest(path: path)
        return try await send(req, as: RoadmapColumnPageResponse.self)
    }

    public func fetchRoadmapItemDetail(id: String) async throws -> RoadmapItemDetailResponse {
        let enc = Self.roadmapPathComponent(id)
        let req = try makeRequest(path: "/engine/roadmap/items/\(enc)")
        return try await send(req, as: RoadmapItemDetailResponse.self)
    }

    public func fetchRoadmapEvents(boardId: String = "global", since: Int = 0, limit: Int? = nil) async throws -> RoadmapEventsResponse {
        var items: [URLQueryItem] = []
        if !boardId.isEmpty && boardId != "global" {
            items.append(URLQueryItem(name: "board", value: boardId))
        }
        if since > 0 {
            items.append(URLQueryItem(name: "since", value: String(since)))
        }
        if let limit, limit > 0 {
            items.append(URLQueryItem(name: "limit", value: String(limit)))
        }
        var comps = URLComponents()
        comps.path = "/engine/roadmap/events"
        comps.queryItems = items.isEmpty ? nil : items
        let req = try makeRequest(path: comps.string ?? "/engine/roadmap/events")
        return try await send(req, as: RoadmapEventsResponse.self)
    }

    public func fetchRoadmapSchema(boardId: String = "global") async throws -> RoadmapSchemaResponse {
        var comps = URLComponents()
        comps.path = "/engine/roadmap/schema"
        if !boardId.isEmpty && boardId != "global" {
            comps.queryItems = [URLQueryItem(name: "board", value: boardId)]
        }
        let req = try makeRequest(path: comps.string ?? "/engine/roadmap/schema")
        return try await send(req, as: RoadmapSchemaResponse.self)
    }

    public func fetchRoadmapViews(boardId: String = "global") async throws -> RoadmapViewsResponse {
        var comps = URLComponents()
        comps.path = "/engine/roadmap/views"
        if !boardId.isEmpty && boardId != "global" {
            comps.queryItems = [URLQueryItem(name: "board", value: boardId)]
        }
        let req = try makeRequest(path: comps.string ?? "/engine/roadmap/views")
        return try await send(req, as: RoadmapViewsResponse.self)
    }

    public func previewRoadmapAiFilter(prompt: String, boardId: String = "global") async throws -> RoadmapFilterPreviewResponse {
        let body = try encodeJSON(RoadmapFilterPreviewRequest(prompt: prompt, boardId: boardId))
        let req = try makeRequest(path: "/engine/roadmap/filter-preview", method: "POST", body: body, includeMutationKey: true)
        return try await send(req, as: RoadmapFilterPreviewResponse.self)
    }

    public func createRoadmapItem(_ request: RoadmapCreateItemRequest) async throws -> RoadmapMutatedResponse {
        let body = try encodeJSON(request)
        let req = try makeRequest(path: "/engine/roadmap/items", method: "POST", body: body, includeMutationKey: true)
        return try await send(req, as: RoadmapMutatedResponse.self)
    }

    public func updateRoadmapItem(
        id: String,
        version: Int? = nil,
        title: String? = nil,
        body: String? = nil,
        priority: Int? = nil,
        assignee: RoadmapPatchValue<String> = .unchanged,
        dueAt: RoadmapPatchValue<String> = .unchanged,
        repo: RoadmapPatchValue<String> = .unchanged,
        fields: [String: String]? = nil,
        archived: Bool? = nil,
        archiveReason: String? = nil
    ) async throws -> RoadmapMutatedResponse {
        var payload: [String: Any] = [:]
        if let version { payload["version"] = version }
        if let title { payload["title"] = title }
        if let body { payload["body"] = body }
        if let priority { payload["priority"] = priority }
        switch assignee {
        case .unchanged: break
        case .clear: payload["assignee"] = NSNull()
        case .set(let v): payload["assignee"] = v
        }
        switch dueAt {
        case .unchanged: break
        case .clear: payload["dueAt"] = NSNull()
        case .set(let v): payload["dueAt"] = v
        }
        switch repo {
        case .unchanged: break
        case .clear: payload["repo"] = NSNull()
        case .set(let v): payload["repo"] = v
        }
        if let fields { payload["fields"] = fields }
        if let archived { payload["archived"] = archived }
        if let archiveReason { payload["archiveReason"] = archiveReason }
        let data = try JSONSerialization.data(withJSONObject: payload, options: [])
        let enc = Self.roadmapPathComponent(id)
        let req = try makeRequest(path: "/engine/roadmap/items/\(enc)", method: "PATCH", body: data, includeMutationKey: true)
        return try await send(req, as: RoadmapMutatedResponse.self)
    }

    public func moveRoadmapItem(id: String, request: RoadmapMoveItemRequest) async throws -> RoadmapMutatedResponse {
        let body = try encodeJSON(request)
        let enc = Self.roadmapPathComponent(id)
        let req = try makeRequest(path: "/engine/roadmap/items/\(enc)/move", method: "POST", body: body, includeMutationKey: true)
        return try await send(req, as: RoadmapMutatedResponse.self)
    }

    public func mutateRoadmapLabels(id: String, add: [String] = [], remove: [String] = []) async throws -> RoadmapMutatedResponse {
        let body = try encodeJSON(RoadmapLabelsRequest(add: add.isEmpty ? nil : add, remove: remove.isEmpty ? nil : remove))
        let enc = Self.roadmapPathComponent(id)
        let req = try makeRequest(path: "/engine/roadmap/items/\(enc)/labels", method: "POST", body: body, includeMutationKey: true)
        return try await send(req, as: RoadmapMutatedResponse.self)
    }

    public func mutateRoadmapDeps(id: String, action: String, kind: String, targetItemId: String) async throws -> RoadmapMutatedResponse {
        let body = try encodeJSON(RoadmapDepsRequest(action: action, kind: kind, targetItemId: targetItemId))
        let enc = Self.roadmapPathComponent(id)
        let req = try makeRequest(path: "/engine/roadmap/items/\(enc)/deps", method: "POST", body: body, includeMutationKey: true)
        return try await send(req, as: RoadmapMutatedResponse.self)
    }

    public func addRoadmapComment(id: String, body: String, idempotencyKey: String? = nil) async throws -> RoadmapMutatedResponse {
        let payload = try encodeJSON(RoadmapCommentRequest(body: body, idempotencyKey: idempotencyKey))
        let enc = Self.roadmapPathComponent(id)
        let req = try makeRequest(path: "/engine/roadmap/items/\(enc)/comments", method: "POST", body: payload, includeMutationKey: true)
        return try await send(req, as: RoadmapMutatedResponse.self)
    }

    public func linkRoadmapTask(id: String, taskId: String, relation: String = "related", unlink: Bool = false) async throws -> RoadmapMutatedResponse {
        var payload: [String: Any] = ["taskId": taskId, "action": unlink ? "unlink" : "link"]
        if !unlink { payload["relation"] = relation }
        let data = try JSONSerialization.data(withJSONObject: payload, options: [])
        let enc = Self.roadmapPathComponent(id)
        let req = try makeRequest(path: "/engine/roadmap/items/\(enc)/link", method: "POST", body: data, includeMutationKey: true)
        return try await send(req, as: RoadmapMutatedResponse.self)
    }

    public func bulkUpdateRoadmapItems(_ request: RoadmapBulkRequest) async throws -> RoadmapMutatedResponse {
        let body = try encodeJSON(request)
        let req = try makeRequest(path: "/engine/roadmap/items/bulk", method: "POST", body: body, includeMutationKey: true)
        return try await send(req, as: RoadmapMutatedResponse.self)
    }

    public func previewRoadmapPromote(id: String, request: RoadmapPromotePreviewRequest = RoadmapPromotePreviewRequest()) async throws -> RoadmapPromotePreviewResponse {
        let body = try encodeJSON(request)
        let enc = Self.roadmapPathComponent(id)
        let req = try makeRequest(path: "/engine/roadmap/items/\(enc)/promote-preview", method: "POST", body: body, includeMutationKey: true)
        return try await send(req, as: RoadmapPromotePreviewResponse.self)
    }

    public func promoteRoadmapItem(id: String, request: RoadmapPromoteRequest) async throws -> RoadmapPromotedResponse {
        let body = try encodeJSON(request)
        let enc = Self.roadmapPathComponent(id)
        let req = try makeRequest(path: "/engine/roadmap/items/\(enc)/promote", method: "POST", body: body, includeMutationKey: true)
        return try await send(req, as: RoadmapPromotedResponse.self)
    }

    public func saveRoadmapView(_ request: RoadmapViewSaveRequest) async throws -> RoadmapMutatedResponse {
        let body = try encodeJSON(request)
        let req = try makeRequest(path: "/engine/roadmap/views", method: "PUT", body: body, includeMutationKey: true)
        return try await send(req, as: RoadmapMutatedResponse.self)
    }

    public func deleteRoadmapView(id: String) async throws -> RoadmapMutatedResponse {
        let enc = Self.roadmapPathComponent(id)
        let req = try makeRequest(path: "/engine/roadmap/views/\(enc)", method: "DELETE", includeMutationKey: true)
        return try await send(req, as: RoadmapMutatedResponse.self)
    }

    public func updateRoadmapConfig(_ request: RoadmapConfigRequest) async throws -> RoadmapMutatedResponse {
        let body = try encodeJSON(request)
        let req = try makeRequest(path: "/engine/roadmap/config", method: "PATCH", body: body, includeMutationKey: true)
        return try await send(req, as: RoadmapMutatedResponse.self)
    }

    public func previewOrApplyRoadmapImport(_ request: RoadmapImportRequest) async throws -> RoadmapImportPreviewResponse {
        let body = try encodeJSON(request)
        let req = try makeRequest(path: "/engine/roadmap/import", method: "POST", body: body, includeMutationKey: true)
        return try await send(req, as: RoadmapImportPreviewResponse.self)
    }

    public func splitRoadmapBoard(_ request: RoadmapSplitRequest) async throws -> RoadmapSplitBoardResponse {
        let body = try encodeJSON(request)
        let req = try makeRequest(path: "/engine/roadmap/split", method: "POST", body: body, includeMutationKey: true)
        return try await send(req, as: RoadmapSplitBoardResponse.self)
    }

    public func fetchDecideDeck(project: String? = nil, cursor: String? = nil) async throws -> DecideDeckResponse {
        var comps = URLComponents()
        comps.path = "/engine/decide/deck"
        var items: [URLQueryItem] = []
        if let project, !project.isEmpty {
            items.append(URLQueryItem(name: "project", value: project))
        }
        if let cursor, !cursor.isEmpty {
            items.append(URLQueryItem(name: "cursor", value: cursor))
        }
        if !items.isEmpty {
            comps.queryItems = items
        }
        let req = try makeRequest(path: comps.string ?? "/engine/decide/deck")
        return try await send(req, as: DecideDeckResponse.self)
    }

    public func executeDecideChoice(
        card: DecideCard,
        choice: DecideChoice,
        note: String? = nil,
        password: String = ""
    ) async throws -> DecideExecutionResult {
        if choice.destructive || choice.tone == "danger" {
            return DecideExecutionResult(ok: false, message: "Destructive actions require opening the card.", needsCardOpen: true)
        }
        if choice.opensPrompt == "card" || choice.actKind == "open" {
            return DecideExecutionResult(ok: false, message: choice.reason ?? card.reason ?? "Open the card to decide.", needsCardOpen: true)
        }

        switch choice.actKind {
        case "approve-plan":
            guard let taskId = choice.taskId, let expectedDigest = choice.digest else {
                return DecideExecutionResult(ok: false, message: "Missing pinned plan details. Open the card.", needsCardOpen: true)
            }
            let approvalCard = try await fetchApprovalCard(taskId: taskId)
            guard approvalCard.problem == nil,
                  let digest = approvalCard.digest,
                  digest == expectedDigest,
                  let nonce = approvalCard.nonce,
                  !nonce.isEmpty
            else {
                return DecideExecutionResult(ok: false, message: approvalCard.problem ?? "Plan changed while waiting. Open the card to review.", needsCardOpen: true)
            }
            do {
                let words = try await approveTask(taskId: taskId, digest: digest, nonce: nonce, password: password)
                return DecideExecutionResult(ok: true, message: words)
            } catch let err as ToolrollClientError {
                switch err {
                case .passwordRequired(let msg), .passwordNotSet(let msg), .fullSignInNeeded(let msg):
                    return DecideExecutionResult(ok: false, message: msg, needsCardOpen: true)
                default:
                    throw err
                }
            }

        case "replan":
            let trimmed = (note ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard let taskId = choice.taskId, let digest = choice.digest, !trimmed.isEmpty else {
                return DecideExecutionResult(ok: false, message: "Add a short note explaining what should change.")
            }
            let enc = Self.roadmapPathComponent(taskId)
            let words = try await sendFormAct(
                path: "/t/\(enc)/plan",
                fields: [("note", trimmed), ("digest", digest)],
                defaultDone: "Sent back for a new plan."
            )
            return DecideExecutionResult(ok: true, message: words)

        case "accept-result":
            guard let taskId = choice.taskId, let runId = choice.runId, let receipt = choice.digest else {
                return DecideExecutionResult(ok: false, message: "Missing result receipt. Open the card.", needsCardOpen: true)
            }
            let words = try await acceptResult(taskId: taskId, runId: runId, receipt: receipt)
            return DecideExecutionResult(ok: true, message: words)

        case "send-back-result":
            let trimmed = (note ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard let taskId = choice.taskId, let runId = choice.runId, !trimmed.isEmpty else {
                return DecideExecutionResult(ok: false, message: "Add a short note explaining what should change.")
            }
            if let batch = choice.batch, !batch.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                return DecideExecutionResult(
                    ok: false,
                    message: "This result has saved notes waiting. Open the result to send it back.",
                    needsCardOpen: true
                )
            }
            let words = try await sendBackResult(taskId: taskId, runId: runId, source: choice.source ?? "none", note: trimmed)
            return DecideExecutionResult(ok: true, message: words)

        case "answer-decision":
            guard let decisionId = choice.decisionId, let optionId = choice.optionId else {
                return DecideExecutionResult(ok: false, message: "Missing decision option. Open the card.", needsCardOpen: true)
            }
            let words = try await answerQuestion(questionId: decisionId, optionId: optionId)
            return DecideExecutionResult(ok: true, message: words)

        case "unhold-task":
            guard let taskId = choice.taskId else {
                return DecideExecutionResult(ok: false, message: "Missing task id.")
            }
            if let holdId = choice.holdId {
                let words = try await resumeHold(taskId: taskId, holdId: holdId)
                return DecideExecutionResult(ok: true, message: words)
            }
            let enc = Self.roadmapPathComponent(taskId)
            let words = try await sendFormAct(path: "/t/\(enc)/unhold", fields: [], defaultDone: "Hold released.")
            return DecideExecutionResult(ok: true, message: words)

        case "retry-task":
            guard let taskId = choice.taskId, let runId = choice.runId, let digest = choice.digest else {
                return DecideExecutionResult(ok: false, message: "Missing retry details. Open the card.", needsCardOpen: true)
            }
            let words = try await retryTask(taskId: taskId, runId: runId, digest: digest)
            return DecideExecutionResult(ok: true, message: words)

        case "roadmap-move":
            guard let itemId = choice.roadmapItemId, let columnId = choice.targetColumnId else {
                return DecideExecutionResult(ok: false, message: "Missing target column. Open the item.", needsCardOpen: true)
            }
            let res = try await moveRoadmapItem(
                id: itemId,
                request: RoadmapMoveItemRequest(columnId: columnId, version: choice.roadmapVersion)
            )
            if res.ok {
                return DecideExecutionResult(ok: true, message: "Moved \(itemId) to \(choice.label).")
            }
            return DecideExecutionResult(ok: false, message: res.message ?? res.error ?? "Could not move item.")

        case "roadmap-archive":
            guard let itemId = choice.roadmapItemId else {
                return DecideExecutionResult(ok: false, message: "Missing roadmap item id.")
            }
            let res = try await updateRoadmapItem(id: itemId, version: choice.roadmapVersion, archived: true)
            if res.ok {
                return DecideExecutionResult(ok: true, message: "Archived \(itemId).")
            }
            return DecideExecutionResult(ok: false, message: res.message ?? res.error ?? "Could not archive item.")

        case "roadmap-promote":
            guard let itemId = choice.roadmapItemId else {
                return DecideExecutionResult(ok: false, message: "Missing roadmap item id.")
            }
            let targetRepo = choice.digest ?? card.repo
            guard let targetRepo, !targetRepo.isEmpty else {
                return DecideExecutionResult(ok: false, message: "Choose a project on the item before promoting.", needsCardOpen: true)
            }
            let preview = try await previewRoadmapPromote(id: itemId, request: RoadmapPromotePreviewRequest(repo: targetRepo))
            if preview.requiresAdditionalAck {
                return DecideExecutionResult(ok: false, message: "Already linked to a task. Open the item to confirm another.", needsCardOpen: true)
            }
            if let expectedVersion = choice.roadmapVersion, preview.itemVersion != expectedVersion {
                return DecideExecutionResult(ok: false, message: "This item changed while waiting. Open the item to review.", needsCardOpen: true)
            }
            let promoted = try await promoteRoadmapItem(
                id: itemId,
                request: RoadmapPromoteRequest(
                    itemVersion: preview.itemVersion,
                    proposalDigest: preview.proposalDigest,
                    repo: preview.repo ?? targetRepo,
                    title: preview.title,
                    goal: preview.goal,
                    outOfScope: preview.outOfScope,
                    touches: preview.touches,
                    acceptance: preview.acceptance,
                    planning: preview.planning,
                    deliverable: preview.deliverable,
                    checks: preview.checks,
                    allowAdditionalTask: false
                )
            )
            if promoted.ok {
                return DecideExecutionResult(ok: true, message: "Turned \(itemId) into task \(promoted.taskId ?? "").", openedTaskId: promoted.taskId)
            }
            return DecideExecutionResult(ok: false, message: promoted.message ?? promoted.error ?? "Could not promote item.")

        case "dismiss-harness-problem":
            let problemId: Int? = choice.incidentId ?? {
                guard card.id.hasPrefix("harness-problem:") else { return nil }
                return Int(card.id.dropFirst("harness-problem:".count))
            }()
            guard let problemId, problemId > 0 else {
                return DecideExecutionResult(ok: false, message: "Missing harness problem id.")
            }
            let words = try await dismissHarnessProblem(id: problemId)
            return DecideExecutionResult(ok: true, message: words)

        default:
            return DecideExecutionResult(ok: false, message: "Open the card to complete this action.", needsCardOpen: true)
        }
    }
}
