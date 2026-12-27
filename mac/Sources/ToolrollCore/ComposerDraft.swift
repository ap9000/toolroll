import Foundation
import enum ToolrollShared.SecretText

public enum SendOutcome: Equatable, Sendable {
    case sent, moved, failed(String)

    public var problem: String? { if case .failed(let words) = self { words } else { nil } }
}

public struct ComposerDraft: Sendable {
    public struct Submission: Sendable, Equatable {
        public let text: String
        public let attachments: [ComposerAttachment]
        public let run: Int?
        public let key: String
        public let expectedPredecessor: String?
        public let leadSession: Int?
        public let version: UUID
        fileprivate let destination: [String?]
    }

    private struct Saved: Codable {
        var text = ""
        var undo: [String] = []
        var redo: [String] = []
        var earlier: [String]?
        var saved: Date

        static func read(_ key: String) -> Saved? {
            guard let data = UserDefaults.standard.data(forKey: key) else { return nil }
            if let kept = try? JSONDecoder().decode(Saved.self, from: data), Date().timeIntervalSince(kept.saved) < 7 * 86400 { return kept }
            UserDefaults.standard.removeObject(forKey: key)
            return nil
        }
    }

    public static let savedPrefix = "toolroll.draft."

    public static func deleteOld() {
        for key in UserDefaults.standard.dictionaryRepresentation().keys where key.hasPrefix(savedPrefix) { _ = Saved.read(key) }
    }

    private struct Step {
        let text: String
        var heldKey: Bool
    }
    private var undo: [Step] = []
    private var redo: [Step] = []
    private var earlier: [String] = []
    private var historyKey: String?
    private var typed = Date()
    private var moving = false
    private var stepping = false
    public private(set) var heldKey = false
    public private(set) var version = UUID()

    public var text: String {
        didSet {
            if text != oldValue {
                typed = Date()
                if !stepping {
                    undo.append(Step(text: oldValue, heldKey: heldKey))
                    redo.removeAll()
                }
                if text.isEmpty { heldKey = false } else if !heldKey, SecretText.mayHoldKey(text) { hold() }
                edited()
                persistHistory()
            }
        }
    }

    public mutating func write(_ next: String, held: Bool) {
        if held { heldKey = true }
        text = next
        if held { hold() }
    }

    public mutating func hold() {
        heldKey = !text.isEmpty
        undo = undo.map { Step(text: $0.text, heldKey: true) }
        redo = redo.map { Step(text: $0.text, heldKey: true) }
        persistHistory()
    }

    private mutating func persistHistory() {
        while undo.count > 40 || undo.reduce(0, { $0 + $1.text.utf8.count }) > 128_000 { undo.removeFirst() }
        guard let historyKey else { return }
        let waiting = earlier.filter { !SecretText.mayHoldKey($0) }
        let kept = heldKey ? Saved(earlier: waiting, saved: typed)
            : Saved(text: text, undo: undo.filter { !$0.heldKey }.map(\.text), redo: redo.filter { !$0.heldKey }.map(\.text), earlier: waiting, saved: typed)
        if !heldKey || !waiting.isEmpty, let data = try? JSONEncoder().encode(kept) {
            UserDefaults.standard.set(data, forKey: historyKey)
        } else {
            UserDefaults.standard.removeObject(forKey: historyKey)
        }
    }

    public mutating func cutKey(leaving rest: String) {
        text = rest
        undo = []
        redo = []
        persistHistory()
    }

    public mutating func restoreHistory(key: String) {
        guard historyKey != key, !isSending, !isQueued, retry == nil else { return }
        let switching = historyKey != nil && !moving
        if moving, let historyKey { UserDefaults.standard.removeObject(forKey: historyKey) }
        historyKey = key
        let saved = Saved.read(key) ?? Saved(saved: Date())
        let held = ([saved.text] + saved.undo + saved.redo).contains(where: SecretText.mayHoldKey)
        guard switching || (text.isEmpty && attachments.isEmpty) else {
            if moving, !held {
                earlier = ((saved.earlier ?? []) + [saved.text]).filter { !$0.isEmpty && $0 != text }
            } else {
                undo = (saved.undo + [saved.text]).filter { !$0.isEmpty && $0 != text }.map { Step(text: $0, heldKey: held) } + undo
                earlier = saved.earlier ?? []
            }
            moving = false
            persistHistory()
            return
        }
        moving = false
        guard attachments.isEmpty else { return }
        earlier = saved.earlier ?? []
        let kept = saved.text.isEmpty ? earlier.popLast() ?? "" : saved.text
        undo = saved.undo.map { Step(text: $0, heldKey: held) }
        redo = saved.redo.map { Step(text: $0, heldKey: held) }
        step(to: Step(text: kept, heldKey: held || SecretText.mayHoldKey(kept)))
        typed = saved.saved
        if UserDefaults.standard.object(forKey: key) != nil { persistHistory() }
    }

    public func moved() -> ComposerDraft {
        var next = ComposerDraft(text: text, attachments: attachments)
        (next.heldKey, next.undo, next.redo, next.earlier) = (heldKey, undo, redo, earlier)
        (next.historyKey, next.moving, next.typed) = (historyKey, true, typed)
        return next
    }

    public mutating func add(_ other: ComposerDraft) {
        write([text, other.text].filter { !$0.isEmpty }.joined(separator: "\n\n"), held: other.heldKey)
        attachments += other.attachments.filter { new in !attachments.contains { $0.path == new.path } }
    }

    private mutating func step(to next: Step) {
        stepping = true
        heldKey = next.heldKey
        text = next.text
        stepping = false
    }

    public mutating func stepHistory(redo forward: Bool) {
        guard !isSending, !isQueued else { return }
        let now = Step(text: text, heldKey: heldKey)
        if forward, let next = redo.popLast() {
            undo.append(now)
            step(to: next)
        } else if !forward, let previous = undo.popLast() {
            redo.append(now)
            step(to: previous)
        }
    }
    public var attachments: [ComposerAttachment] { didSet { if attachments != oldValue { edited() } } }
    public private(set) var problem: String?
    public private(set) var queueID: UUID?
    public var isQueued: Bool { queueID != nil }
    private var queuedTurn: String?
    public private(set) var delivered = false
    private var sending: Submission?
    private(set) var retry: Submission?

    public init(text: String = "", attachments: [ComposerAttachment] = []) {
        self.text = text
        self.attachments = attachments
        heldKey = SecretText.mayHoldKey(text)
    }

    public var isSending: Bool { sending != nil }
    public var isEmpty: Bool { text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && attachments.isEmpty }

    private mutating func edited() {
        version = UUID()
        delivered = false
        problem = nil
        retry = nil
        if isEmpty { cancelQueue() }
    }

    public mutating func cancelQueue() {
        queueID = nil
        queuedTurn = nil
    }

    public mutating func failQueue(_ reason: String) {
        cancelQueue()
        problem = reason
    }

    public mutating func begin(running: Bool = false, turn: String? = nil, run: Int? = nil,
                               destination: [String?] = [], leadSession: Int? = nil) -> Submission? {
        guard !isSending, !isQueued, !isEmpty else { return nil }
        if let retry, retry.run != run {
            problem = "The attempt changed. Review and edit your note before sending."
            return nil
        }
        problem = nil
        if running {
            guard let turn, !turn.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                problem = "Can’t identify the current reply. Wait for it to finish, then send."
                return nil
            }
            guard retry == nil else {
                problem = "Wait for this reply to finish before retrying."
                return nil
            }
            queueID = UUID()
            queuedTurn = turn
            return nil
        }
        if retry?.destination != destination { retry = nil }
        if let previous = retry?.leadSession, previous != 0, previous != leadSession {
            problem = "The Lead conversation changed. Review and edit your message before sending."
            return nil
        }
        let sent = retry ?? Submission(text: text, attachments: attachments, run: run,
                                       key: DirectChatDateParser.makeHex32RequestId(), expectedPredecessor: turn,
                                       leadSession: leadSession, version: version, destination: destination)
        sending = sent
        return sent
    }

    public mutating func turnEnded(running: Bool, turn: String? = nil, status: String?, held: String? = nil) -> Submission? {
        guard isQueued, !running else { return nil }
        if let held {
            failQueue(held)
        } else if queuedTurn == nil || queuedTurn != turn {
            failQueue("The conversation moved on. Review your message before retrying.")
        } else if status != "completed" {
            failQueue("The previous turn didn’t finish.")
        } else {
            cancelQueue()
            return begin(turn: turn)
        }
        return nil
    }

    public mutating func keep(_ sent: Submission, problem: String? = nil) {
        guard sending == sent else { return }
        sending = nil
        self.problem = problem
    }

    public mutating func fail(_ reason: String) { problem = reason }

    public mutating func finish(_ sent: Submission, _ outcome: SendOutcome) {
        guard sending == sent else { return }
        sending = nil
        guard text == sent.text, attachments == sent.attachments else {
            problem = outcome.problem
            return
        }
        switch outcome {
        case .failed(let words):
            retry = sent
            problem = words
        case .sent, .moved:
            text = ""
            attachments = []
            undo = []
            redo = []
            if let last = earlier.popLast() {
                step(to: Step(text: last, heldKey: SecretText.mayHoldKey(last)))
            } else if let historyKey {
                UserDefaults.standard.removeObject(forKey: historyKey)
            }
            delivered = true
        }
    }
}
