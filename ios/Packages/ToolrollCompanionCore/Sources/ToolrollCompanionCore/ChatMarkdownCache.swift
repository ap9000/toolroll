import Foundation
import ToolrollShared

/// Thread-safe, bounded LRU cache of parsed chat Markdown blocks (with inline `AttributedString`s pre-built and all
/// links/images stripped). Keyed by `(messageId, textHash)` so SwiftUI message rows never run `ChatMarkdown.blocks`
/// or `AttributedString(markdown:)` synchronously inside `body`.
public final class ChatMarkdownCache: @unchecked Sendable {
    public static let shared = ChatMarkdownCache()
    public static let defaultCapacity = 512

    public struct Key: Hashable, Sendable {
        public let messageId: String
        public let textHash: UInt64

        public init(messageId: String, textHash: UInt64) {
            self.messageId = messageId
            self.textHash = textHash
        }

        public init(messageId: String, text: String) {
            self.messageId = messageId
            self.textHash = ChatMarkdownCache.hash(text)
        }
    }

    public enum ParsedBlock: Equatable, Sendable {
        case prose(AttributedString)
        case code(language: String?, text: String)
    }

    public struct Stats: Equatable, Sendable {
        public let hits: Int
        public let misses: Int
        public let count: Int
    }

    private struct InFlightKey: Hashable {
        let key: Key
        let sourceText: String
    }

    private final class NodeCounter: @unchecked Sendable {
        private let lock = NSLock()
        private var count = 0
        var value: Int { lock.withLock { count } }
        func increment() { lock.withLock { count += 1 } }
        func decrement() { lock.withLock { count -= 1 } }
    }

    private final class Node {
        let key: Key
        var sourceText: String
        var blocks: [ParsedBlock]
        weak var prev: Node?
        var next: Node?
        private let counter: NodeCounter

        init(key: Key, sourceText: String, blocks: [ParsedBlock], counter: NodeCounter) {
            self.key = key
            self.sourceText = sourceText
            self.blocks = blocks
            self.counter = counter
            counter.increment()
        }

        deinit {
            counter.decrement()
        }
    }

    private let lock = NSLock()
    private let capacity: Int
    private let parse: @Sendable (String) -> [ParsedBlock]
    private let nodeCounter = NodeCounter()
    private var nodes: [Key: Node] = [:]
    private var head: Node?
    private var tail: Node?
    private var inFlight: [InFlightKey: Task<[ParsedBlock], Never>] = [:]
    private var generation: UInt64 = 0
    private var hits = 0
    private var misses = 0

    public convenience init(capacity: Int = defaultCapacity) {
        self.init(capacity: capacity, parse: Self.parseBlocks)
    }

    /// `parse` is every parse this cache makes, so a test can count them.
    init(capacity: Int, parse: @escaping @Sendable (String) -> [ParsedBlock]) {
        self.capacity = max(1, capacity)
        self.parse = parse
    }

    deinit {
        unlinkAllLocked()
    }

    /// Fast, allocation-free deterministic 64-bit FNV-1a hash over UTF-8 bytes.
    public static func hash(_ text: String) -> UInt64 {
        var value: UInt64 = 14_695_981_039_346_656_037
        let prime: UInt64 = 1_099_511_628_211
        for byte in text.utf8 {
            value ^= UInt64(byte)
            value &*= prime
        }
        return value
    }

    /// Parses raw reply text into display-ready blocks with inline Markdown resolved and links stripped.
    public static func parseBlocks(_ text: String) -> [ParsedBlock] {
        guard !text.isEmpty else { return [] }
        return ChatMarkdown.blocks(text).map { block in
            switch block {
            case .prose(let prose):
                return .prose(CompanionText.inlineMarkdown(prose))
            case .code(let language, let code):
                return .code(language: language, text: code)
            }
        }
    }

    /// O(1) cache lookup. Never parses synchronously; returns `nil` on a miss.
    public func cached(messageId: String, text: String) -> [ParsedBlock]? {
        cached(key: Key(messageId: messageId, text: text), text: text)
    }

    /// O(1) cache lookup using a precomputed `(messageId, textHash)` key. Never parses synchronously.
    public func cached(key: Key, text: String) -> [ParsedBlock]? {
        lock.withLock {
            guard let node = nodes[key], node.sourceText == text else {
                misses += 1
                return nil
            }
            hits += 1
            moveToFront(node)
            return node.blocks
        }
    }

    /// Parses `text` off the caller's actor (never on the main render pass) and caches the result under `(messageId, textHash)`.
    /// Concurrent requests for the same key share one background parse.
    public func parseAndCache(messageId: String, text: String) async -> [ParsedBlock] {
        let key = Key(messageId: messageId, text: text)
        return await parseAndCache(key: key, text: text)
    }

    /// Parses `text` off the caller's actor using a precomputed key and caches the result.
    public func parseAndCache(key: Key, text: String) async -> [ParsedBlock] {
        if let existing = cached(key: key, text: text) {
            return existing
        }
        let flightKey = InFlightKey(key: key, sourceText: text)
        let task: Task<[ParsedBlock], Never> = lock.withLock {
            if let node = nodes[key], node.sourceText == text {
                moveToFront(node)
                let blocks = node.blocks
                return Task { blocks }
            }
            if let running = inFlight[flightKey] {
                return running
            }
            let startedGen = generation
            let created = Task.detached(priority: .userInitiated) { [weak self, parse] in
                let parsed = parse(text)
                self?.finishParse(key: key, text: text, blocks: parsed, generation: startedGen)
                return parsed
            }
            inFlight[flightKey] = created
            return created
        }
        return await task.value
    }

    /// Warms the cache in the background for a sequence of `(messageId, text)` pairs (pass newest-first so visible rows
    /// land first). Skips entries already present and stops cleanly if cancelled.
    @discardableResult
    public func prewarm(
        _ entries: [(messageId: String, text: String)],
        priority: TaskPriority = .userInitiated
    ) -> Task<Void, Never> {
        let startedGen = lock.withLock { generation }
        return Task.detached(priority: priority) { [weak self] in
            for entry in entries {
                if Task.isCancelled { return }
                guard let self else { return }
                guard !entry.text.isEmpty else { continue }
                let key = Key(messageId: entry.messageId, text: entry.text)
                let shouldParse: Bool = self.lock.withLock {
                    guard self.generation == startedGen else { return false }
                    if let node = self.nodes[key], node.sourceText == entry.text {
                        return false
                    }
                    return true
                }
                guard shouldParse else { continue }
                let parsed = self.parse(entry.text)
                if Task.isCancelled { return }
                self.insertIfGeneration(key: key, text: entry.text, blocks: parsed, generation: startedGen)
            }
        }
    }

    /// Removes every cached entry (e.g. on sign-out, unpair, Mac switch, or memory warning) and invalidates in-flight parses.
    public func clear() {
        let cancelled: [Task<[ParsedBlock], Never>] = lock.withLock {
            generation &+= 1
            nodes.removeAll(keepingCapacity: false)
            unlinkAllLocked()
            let running = Array(inFlight.values)
            inFlight.removeAll(keepingCapacity: false)
            return running
        }
        for task in cancelled { task.cancel() }
    }

    /// Removes every cached entry whose `messageId` starts with `prefix` (e.g. a refused thread) and invalidates in-flight parses.
    public func removeAll(messageIdPrefix prefix: String) {
        let cancelled: [Task<[ParsedBlock], Never>] = lock.withLock {
            generation &+= 1
            let matching = nodes.keys.filter { $0.messageId.hasPrefix(prefix) }
            for key in matching {
                if let node = nodes.removeValue(forKey: key) {
                    unlink(node)
                }
            }
            var tasks: [Task<[ParsedBlock], Never>] = []
            for (flightKey, task) in inFlight where flightKey.key.messageId.hasPrefix(prefix) {
                inFlight.removeValue(forKey: flightKey)
                tasks.append(task)
            }
            return tasks
        }
        for task in cancelled { task.cancel() }
    }

    public var count: Int { lock.withLock { nodes.count } }

    /// Test helper: number of live LRU `Node` instances still retained in memory.
    var liveNodeCount: Int { nodeCounter.value }

    public var stats: Stats {
        lock.withLock { Stats(hits: hits, misses: misses, count: nodes.count) }
    }

    // MARK: - Private LRU helpers (called under `lock`)

    private func finishParse(key: Key, text: String, blocks: [ParsedBlock], generation startedGen: UInt64) {
        lock.withLock {
            inFlight.removeValue(forKey: InFlightKey(key: key, sourceText: text))
            guard generation == startedGen else { return }
            upsertLocked(key: key, text: text, blocks: blocks)
        }
    }

    private func insertIfGeneration(key: Key, text: String, blocks: [ParsedBlock], generation startedGen: UInt64) {
        lock.withLock {
            guard generation == startedGen else { return }
            upsertLocked(key: key, text: text, blocks: blocks)
        }
    }

    private func upsertLocked(key: Key, text: String, blocks: [ParsedBlock]) {
        if let existing = nodes[key] {
            existing.sourceText = text
            existing.blocks = blocks
            moveToFront(existing)
            return
        }
        let node = Node(key: key, sourceText: text, blocks: blocks, counter: nodeCounter)
        nodes[key] = node
        insertAtFront(node)
        while nodes.count > capacity, let evicted = tail {
            nodes.removeValue(forKey: evicted.key)
            unlink(evicted)
        }
    }

    private func unlinkAllLocked() {
        var current = head
        head = nil
        tail = nil
        while let node = current {
            current = node.next
            node.prev = nil
            node.next = nil
        }
    }

    private func insertAtFront(_ node: Node) {
        node.prev = nil
        node.next = head
        head?.prev = node
        head = node
        if tail == nil { tail = node }
    }

    private func unlink(_ node: Node) {
        let prev = node.prev
        let next = node.next
        if let prev { prev.next = next } else { head = next }
        if let next { next.prev = prev } else { tail = prev }
        node.prev = nil
        node.next = nil
    }

    private func moveToFront(_ node: Node) {
        guard head !== node else { return }
        unlink(node)
        insertAtFront(node)
    }
}

/// Source controls are separate from prose. Never use a model-provided link label as the destination.
public struct ChatSource: Identifiable, Sendable {
    public var id: String { url.absoluteString }
    public let url: URL
    public let host: String

    public static func sources(in text: String) -> [Self] {
        guard text.localizedCaseInsensitiveContains("https://") else { return [] }
        var seen = Set<String>()
        var results: [Self] = []
        for case .prose(let prose) in ChatMarkdown.blocks(text) {
            guard let parsed = try? AttributedString(markdown: prose, options: .init(
                interpretedSyntax: .inlineOnlyPreservingWhitespace)) else { continue }
            for run in parsed.runs {
                guard let url = run.link, run.imageURL == nil,
                      url.scheme?.lowercased() == "https", url.user == nil, url.password == nil,
                      url.port == nil || url.port == 443,
                      let host = url.host(percentEncoded: true)?.lowercased(),
                      host.wholeMatch(of: /[a-z0-9][a-z0-9.-]*\.[a-z]{2,63}/) != nil,
                      !host.hasSuffix(".local"), !host.hasSuffix(".localhost"),
                      host.utf8.count <= 253, host.split(separator: ".", omittingEmptySubsequences: false).allSatisfy({
                          !$0.isEmpty && $0.utf8.count <= 63 && !$0.hasPrefix("-") && !$0.hasSuffix("-")
                      }), var components = URLComponents(url: url, resolvingAgainstBaseURL: false) else { continue }
                components.scheme = "https"
                components.host = host
                components.port = nil
                components.fragment = nil
                guard let canonical = components.url, seen.insert(canonical.absoluteString).inserted else { continue }
                results.append(Self(url: url, host: host))
                if results.count == 32 { return results }
            }
        }
        return results
    }
}
