import CoreGraphics
import Foundation

public enum PaneSplitAxis: String, Codable, Sendable, Equatable {
    case horizontal
    case vertical
}

public enum PaneContentKind: Codable, Sendable, Equatable, Hashable {
    case activeWork
    case terminal(program: String, project: String?)
    case artifact
    case cliThread(threadId: String)
    case agentChat(threadId: String)

    public var defaultSymbol: String {
        switch self {
        case .activeWork: "checklist"
        case .terminal(let program, _):
            switch program.lowercased() {
            case "claude": "sparkles"
            case "codex": "cpu"
            case "gemini": "wand.and.stars"
            default: "terminal"
            }
        case .artifact: "doc.richtext"
        case .cliThread: "terminal"
        case .agentChat: "bubble.left.and.bubble.right"
        }
    }

    public var defaultName: String {
        switch self {
        case .activeWork: "Work"
        case .terminal(let program, _):
            switch program.lowercased() {
            case "claude": "Claude Code"
            case "codex": "Codex"
            case "gemini": "Gemini"
            case "antigravity": "Antigravity"
            default: "Terminal"
            }
        case .artifact: "Document"
        case .cliThread: "Local Session"
        case .agentChat: "Direct Chat"
        }
    }
}

public struct WorkbenchPane: Identifiable, Codable, Sendable, Equatable {
    public let id: UUID
    public var content: PaneContentKind

    public init(id: UUID = UUID(), content: PaneContentKind) {
        self.id = id
        self.content = content
    }
}

public indirect enum PaneNode: Codable, Sendable, Equatable {
    case leaf(WorkbenchPane)
    case split(id: UUID, axis: PaneSplitAxis, first: PaneNode, second: PaneNode)

    public var leaves: [WorkbenchPane] {
        switch self {
        case .leaf(let pane): [pane]
        case .split(_, _, let first, let second): first.leaves + second.leaves
        }
    }

    public var splitIDs: Set<UUID> {
        switch self {
        case .leaf: []
        case let .split(id, _, first, second): first.splitIDs.union(second.splitIDs).union([id])
        }
    }

    public func pane(id: UUID) -> WorkbenchPane? {
        switch self {
        case .leaf(let pane): pane.id == id ? pane : nil
        case .split(_, _, let first, let second): first.pane(id: id) ?? second.pane(id: id)
        }
    }

    public func splitting(targetId: UUID, axis: PaneSplitAxis, with newPane: WorkbenchPane, splitId: UUID = UUID()) -> PaneNode {
        switch self {
        case .leaf(let pane):
            guard pane.id == targetId else { return self }
            return .split(id: splitId, axis: axis, first: .leaf(pane), second: .leaf(newPane))
        case .split(let id, let existingAxis, let first, let second):
            return .split(
                id: id,
                axis: existingAxis,
                first: first.splitting(targetId: targetId, axis: axis, with: newPane, splitId: splitId),
                second: second.splitting(targetId: targetId, axis: axis, with: newPane, splitId: splitId)
            )
        }
    }

    public func removing(targetId: UUID) -> PaneNode? {
        switch self {
        case .leaf(let pane):
            return pane.id == targetId ? nil : self
        case .split(let id, let axis, let first, let second):
            let nextFirst = first.removing(targetId: targetId)
            let nextSecond = second.removing(targetId: targetId)
            switch (nextFirst, nextSecond) {
            case (nil, nil): return nil
            case (let survivor?, nil): return survivor
            case (nil, let survivor?): return survivor
            case (let f?, let s?): return .split(id: id, axis: axis, first: f, second: s)
            }
        }
    }

    public func swapping(_ a: WorkbenchPane, _ b: WorkbenchPane) -> PaneNode {
        switch self {
        case .leaf(let pane):
            if pane.id == a.id { return .leaf(b) }
            if pane.id == b.id { return .leaf(a) }
            return self
        case .split(let id, let axis, let first, let second):
            return .split(id: id, axis: axis, first: first.swapping(a, b), second: second.swapping(a, b))
        }
    }
}

public struct PaneWorkspaceState: Sendable, Equatable {
    public var root: PaneNode
    public var focusedPaneId: UUID
    public var zoomedPaneId: UUID?

    public init(initialContent: PaneContentKind = .activeWork) {
        let pane = WorkbenchPane(content: initialContent)
        self.root = .leaf(pane)
        self.focusedPaneId = pane.id
        self.zoomedPaneId = nil
    }

    public var allLeaves: [WorkbenchPane] { root.leaves }

    public var isPrimaryWorkFocused: Bool {
        root.pane(id: focusedPaneId)?.content == .activeWork
    }

    public static func splittable(_ content: PaneContentKind) -> Bool {
        content != .activeWork
    }

    public static func defaultSplitContent(
        existing: [PaneContentKind],
        chatThreadIds: [String],
        cliThreadIds: [String],
        terminalProject: String?? = .none
    ) -> PaneContentKind {
        if let chat = chatThreadIds.first(where: { !existing.contains(.agentChat(threadId: $0)) }) {
            return .agentChat(threadId: chat)
        }
        if let cli = cliThreadIds.first(where: { !existing.contains(.cliThread(threadId: $0)) }) {
            return .cliThread(threadId: cli)
        }
        if case .some(let project) = terminalProject, !existing.contains(where: { if case .terminal = $0 { return true } else { return false } }) {
            return .terminal(program: "shell", project: project)
        }
        return .artifact
    }
    public var isSplit: Bool { allLeaves.count > 1 }
    public var focusedPane: WorkbenchPane? { root.pane(id: focusedPaneId) ?? allLeaves.first }

    public var zoomedPane: WorkbenchPane? {
        guard let zoomedPaneId, isSplit else { return nil }
        return root.pane(id: zoomedPaneId)
    }

    @discardableResult
    public mutating func split(paneId: UUID? = nil, axis: PaneSplitAxis, newContent: PaneContentKind) -> WorkbenchPane {
        let requested = paneId ?? focusedPaneId
        let target = root.pane(id: requested)?.id ?? root.pane(id: focusedPaneId)?.id ?? allLeaves.first?.id ?? requested
        let created = WorkbenchPane(content: newContent)
        root = root.splitting(targetId: target, axis: axis, with: created)
        zoomedPaneId = nil
        focusedPaneId = created.id
        return created
    }

    @discardableResult
    public mutating func moveTerminal(_ source: UUID, beside target: UUID, axis: PaneSplitAxis) -> Bool {
        guard source != target, let leaf = root.pane(id: source), case .terminal = leaf.content,
              let remaining = root.removing(targetId: source), remaining.pane(id: target) != nil else {
            return false
        }
        root = remaining.splitting(targetId: target, axis: axis, with: leaf)
        zoomedPaneId = nil
        focusedPaneId = source
        return true
    }

    public mutating func toggleZoom(paneId: UUID? = nil) {
        let target = paneId ?? focusedPaneId
        guard isSplit, root.pane(id: target) != nil else {
            zoomedPaneId = nil
            return
        }
        focusedPaneId = target
        zoomedPaneId = (zoomedPaneId == target) ? nil : target
    }

    public func canClose(paneId: UUID? = nil) -> Bool {
        let target = paneId ?? focusedPaneId
        let leaves = allLeaves
        guard leaves.count > 1, let pane = root.pane(id: target) else { return false }
        if pane.content == .activeWork && leaves.filter({ $0.content == .activeWork }).count <= 1 {
            return false
        }
        return true
    }

    @discardableResult
    public mutating func close(paneId: UUID? = nil) -> Bool {
        let target = paneId ?? focusedPaneId
        let leavesBefore = allLeaves
        guard canClose(paneId: target),
              let index = leavesBefore.firstIndex(where: { $0.id == target }),
              let updated = root.removing(targetId: target)
        else { return false }

        root = updated
        if zoomedPaneId == target || !isSplit {
            zoomedPaneId = nil
        }
        if focusedPaneId == target {
            let remaining = allLeaves
            let nextIndex = min(index, remaining.count - 1)
            if remaining.indices.contains(nextIndex) {
                focusedPaneId = remaining[nextIndex].id
            }
        }
        return true
    }

    public mutating func focus(paneId: UUID) {
        guard root.pane(id: paneId) != nil else { return }
        focusedPaneId = paneId
    }

    public mutating func focusPrimaryWork() {
        zoomedPaneId = nil
        if let primary = allLeaves.first(where: { $0.content == .activeWork }) {
            focusedPaneId = primary.id
        }
    }

    public mutating func focusAdjacent(step: Int) {
        let leaves = allLeaves
        guard leaves.count > 1 else { return }
        let idx = leaves.firstIndex(where: { $0.id == focusedPaneId }) ?? 0
        let next = (idx + step % leaves.count + leaves.count) % leaves.count
        focusedPaneId = leaves[next].id
        if zoomedPaneId != nil {
            zoomedPaneId = focusedPaneId
        }
    }

    @discardableResult
    public mutating func moveFocused(step: Int) -> Bool {
        let leaves = allLeaves
        guard leaves.count > 1,
              let idx = leaves.firstIndex(where: { $0.id == focusedPaneId })
        else { return false }
        let targetIdx = (idx + step % leaves.count + leaves.count) % leaves.count
        guard targetIdx != idx else { return false }
        root = root.swapping(leaves[idx], leaves[targetIdx])
        return true
    }
}

public struct PaneLayout: Sendable {
    public struct Divider: Identifiable, Sendable {
        public let id: UUID
        public let axis: PaneSplitAxis
        public let frame: CGRect
        public let bounds: ClosedRange<CGFloat>
        public let length: CGFloat
        public let position: CGFloat
        let children: PaneNode

        public func ratio(moving distance: CGFloat) -> CGFloat {
            guard length > 0 else { return 0.5 }
            return min(bounds.upperBound, max(bounds.lowerBound, position + distance)) / length
        }
    }

    public private(set) var frames: [UUID: CGRect] = [:]
    public private(set) var dividers: [Divider] = []

    public init(root: PaneNode, size: CGSize, gap: CGFloat, ratios: [UUID: CGFloat]) {
        let leafSize = CGSize(width: 280, height: 160)
        var minima: [UUID: CGSize] = [:]
        func measure(_ node: PaneNode) -> CGSize {
            guard case let .split(id, axis, first, second) = node else {
                return leafSize
            }
            let a = measure(first), b = measure(second)
            let minimum = axis == .horizontal
                ? CGSize(width: a.width + gap + b.width, height: max(a.height, b.height))
                : CGSize(width: max(a.width, b.width), height: a.height + gap + b.height)
            minima[id] = minimum
            return minimum
        }

        func place(_ node: PaneNode, in rect: CGRect) {
            switch node {
            case .leaf(let pane):
                frames[pane.id] = rect
            case let .split(id, axis, first, second):
                let horizontal = axis == .horizontal
                func minimum(_ node: PaneNode) -> CGFloat {
                    guard case .split(let child, _, _, _) = node, let size = minima[child] else {
                        return horizontal ? leafSize.width : leafSize.height
                    }
                    return horizontal ? size.width : size.height
                }
                let span = horizontal ? rect.width : rect.height
                let length = max(0, span - gap)
                let a = minimum(first), b = minimum(second)
                let lower = max(a, length * 0.15), upper = min(length - b, length * 0.85)
                let compressed = (length * a / (a + b)).rounded(.down)
                let range = lower <= upper ? lower...upper : compressed...compressed
                let desired = (length * (ratios[id] ?? 0.5)).rounded()
                let position = min(range.upperBound, max(range.lowerBound, desired))
                let edge: CGRectEdge = horizontal ? .minXEdge : .minYEdge
                let (left, rest) = rect.divided(atDistance: position, from: edge)
                let (line, right) = rest.divided(atDistance: min(span, gap), from: edge)
                dividers.append(Divider(id: id, axis: axis, frame: line, bounds: range,
                                        length: length, position: position, children: node))
                place(first, in: left)
                place(second, in: right)
            }
        }

        _ = measure(root)
        place(root, in: CGRect(origin: .zero, size: size))
    }

    public func nearestDivider(to pane: UUID, axis: PaneSplitAxis) -> Divider? {
        dividers.last { $0.axis == axis && $0.children.pane(id: pane) != nil }
    }
}
