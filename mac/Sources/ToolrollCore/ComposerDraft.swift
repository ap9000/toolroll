import Foundation
import enum ToolrollShared.SendSetup
import enum ToolrollShared.SecretText
import struct ToolrollShared.LeadMessageCrew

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
        public let crew: LeadMessageCrew?
        fileprivate var setup: SendSetup?
        fileprivate let destination: [String?]
    }

    private struct Saved: Codable {
        var text = ""
        var undo: [String] = []
        var redo: [String] = []
        var earlier: [String]?
        var saved: Date
        var shared: String?

        var held: Bool { ([text] + undo + redo).contains(where: SecretText.mayHoldKey) }

        func steps(besides shown: String) -> [Step] {
            ((earlier ?? []) + [text]).filter { !$0.isEmpty && $0 != shown }.map { Step(text: $0, heldKey: held || SecretText.mayHoldKey($0)) }
        }

        static func read(_ key: String, now: Date) -> Saved? {
            guard let data = UserDefaults.standard.data(forKey: key) else { return nil }
            if let kept = try? JSONDecoder().decode(Saved.self, from: data), now.timeIntervalSince(kept.saved) < 7 * 86400 { return kept }
            UserDefaults.standard.removeObject(forKey: key)
            return nil
        }
    }

    public static let savedPrefix = "toolroll.draft."

    public static func deleteOld(and gone: String? = nil, now: Date = Date()) {
        for key in UserDefaults.standard.dictionaryRepresentation().keys where key.hasPrefix(savedPrefix) {
            if let gone, key.hasPrefix(gone) { UserDefaults.standard.removeObject(forKey: key) } else { _ = Saved.read(key, now: now) }
        }
    }

    private enum EditCluster: Sendable {
        case none
        case insertWord
        case deleteChars
    }

    private struct Step {
        let text: String
        var heldKey: Bool
        var attachments: [ComposerAttachment] = []
    }
    private static let coalesceWindow: TimeInterval = 1.5
    private var undo: [Step] = []
    private var redo: [Step] = []
    private var earlier: [Step] = []
    private var historyKey: String?
    private var aside: String?
    private var waiting = false
    public private(set) var shared: String?
    private var sharedHeld = false
    private var typed: Date
    private var editCluster: EditCluster = .none
    private var moving = false
    private var stepping = false
    private var writingProgrammatically = false
    private let now: @Sendable () -> Date
    public private(set) var heldKey = false
    public private(set) var version = UUID()

    public var text: String {
        didSet {
            if text != oldValue {
                let current = now()
                let elapsed = current.timeIntervalSince(typed)
                typed = current
                if !stepping {
                    recordUndoStep(from: oldValue, to: text, elapsed: elapsed)
                    redo.removeAll()
                } else {
                    editCluster = .none
                }
                if text.isEmpty { heldKey = false } else if !heldKey, SecretText.mayHoldKey(text) { hold() }
                edited()
                persistHistory()
            }
        }
    }

    private mutating func recordUndoStep(from oldValue: String, to newValue: String, elapsed: TimeInterval) {
        let continues = elapsed >= 0 && elapsed < Self.coalesceWindow && !undo.isEmpty
        let canGroup = !writingProgrammatically && !heldKey
        let previous = editCluster
        editCluster = .none
        if canGroup, let added = newValue.last, newValue.dropLast() == oldValue {
            if !added.isWhitespace { editCluster = .insertWord }
            if continues && previous == .insertWord { return }
        } else if canGroup, let removed = oldValue.last, !removed.isWhitespace, oldValue.dropLast() == newValue {
            editCluster = .deleteChars
            if continues && previous == .deleteChars { return }
        }
        undo.append(Step(text: oldValue, heldKey: heldKey))
    }

    public mutating func write(_ next: String, held: Bool) {
        if held { heldKey = true }
        writingProgrammatically = true
        text = next
        writingProgrammatically = false
        if held { hold() }
    }

    public mutating func hold() {
        heldKey = !text.isEmpty
        sharedHeld = true
        undo = undo.map { Step(text: $0.text, heldKey: true) }
        redo = redo.map { Step(text: $0.text, heldKey: true) }
        persistHistory()
    }

    private mutating func persistHistory() {
        while undo.count > 40 || undo.reduce(0, { $0 + $1.text.utf8.count }) > 128_000 { undo.removeFirst() }
        guard let historyKey else { return }
        let behind = earlier.filter { !$0.heldKey }.map(\.text)
        let kept = heldKey ? Saved(earlier: behind, saved: typed)
            : Saved(text: text, undo: undo.filter { !$0.heldKey }.map(\.text), redo: redo.filter { !$0.heldKey }.map(\.text), earlier: behind, saved: typed, shared: sharedHeld ? nil : shared)
        if ([kept.text] + kept.undo + kept.redo + behind).contains(where: { !$0.isEmpty }), let data = try? JSONEncoder().encode(kept) {
            UserDefaults.standard.set(data, forKey: historyKey)
        } else {
            UserDefaults.standard.removeObject(forKey: historyKey)
        }
    }

    public mutating func cutKey(leaving rest: String) {
        text = rest
        undo = []
        redo = []
        editCluster = .none
        persistHistory()
    }

    public mutating func restoreHistory(key: String) {
        if waiting, historyKey == key {
            waiting = false
            if !isEmpty { return }
            historyKey = nil
        }
        guard historyKey != key, !isSending, !isQueued, retry == nil else { return }
        let switching = historyKey != nil
        historyKey = key
        let saved = Saved.read(key, now: now()) ?? Saved(saved: now())
        let held = saved.held
        editCluster = .none
        guard switching || (text.isEmpty && attachments.isEmpty) else {
            if moving {
                earlier = saved.steps(besides: text)
            } else {
                undo = (saved.undo + [saved.text]).filter { !$0.isEmpty && $0 != text }.map { Step(text: $0, heldKey: held) } + undo
                earlier = saved.steps(besides: saved.text)
            }
            moving = false
            persistHistory()
            return
        }
        moving = false
        guard attachments.isEmpty else { return }
        earlier = saved.steps(besides: saved.text)
        let kept = saved.text.isEmpty ? earlier.popLast()?.text ?? "" : saved.text
        undo = saved.undo.map { Step(text: $0, heldKey: held) }
        redo = saved.redo.map { Step(text: $0, heldKey: held) }
        step(to: Step(text: kept, heldKey: held || SecretText.mayHoldKey(kept)))
        (typed, shared) = (saved.saved, saved.shared)
        if UserDefaults.standard.object(forKey: key) != nil { persistHistory() }
    }

    public func moved() -> ComposerDraft {
        var next = ComposerDraft(text: text, attachments: attachments, now: now)
        (next.heldKey, next.undo, next.redo, next.earlier) = (heldKey, undo, redo, earlier)
        (next.historyKey, next.waiting, next.moving, next.typed) = (historyKey, waiting, !waiting, typed)
        return next
    }

    public mutating func wait(for key: String) {
        (historyKey, waiting) = (key, true)
        earlier = Saved.read(key, now: now())?.steps(besides: text) ?? []
        if !text.isEmpty { persistHistory() }
    }

    public mutating func setAside() {
        (aside, historyKey) = (historyKey, nil)
    }

    public var isAside: Bool { aside != nil }

    public mutating func rejoin(_ other: ComposerDraft) {
        (historyKey, aside) = (aside ?? historyKey, nil)
        if isSending, !other.isEmpty {
            earlier.append(Step(text: other.text, heldKey: other.heldKey, attachments: other.attachments))
        } else if !other.isEmpty {
            write([text, other.text].filter { !$0.isEmpty }.joined(separator: "\n\n"), held: other.heldKey)
            attachments += other.attachments.filter { new in !attachments.contains { $0.path == new.path } }
        }
        persistHistory()
    }

    public mutating func share(_ words: String) {
        write(words, held: false)
        (shared, sharedHeld) = (words.isEmpty ? nil : words, heldKey)
        persistHistory()
    }

    public mutating func unshare(clearing: Bool = false) {
        let words = shared
        shared = nil
        if clearing, !isSending, text == words {
            text = ""
            undo.removeAll { $0.text == words }
        }
        persistHistory()
    }

    private mutating func step(to next: Step) {
        stepping = true
        heldKey = next.heldKey
        text = next.text
        stepping = false
    }

    public mutating func stepHistory(redo forward: Bool) {
        guard !isSending, !isQueued else { return }
        editCluster = .none
        let current = Step(text: text, heldKey: heldKey)
        if forward, let next = redo.popLast() {
            undo.append(current)
            step(to: next)
        } else if !forward, let previous = undo.popLast() {
            redo.append(current)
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
    public var retrySetup: SendSetup? { retry?.setup }

    public func leadTarget(crew: LeadMessageCrew?, setup: SendSetup?) -> (crew: LeadMessageCrew?, setup: SendSetup?) {
        if let setup { return (nil, setup) }
        if let crew { return (crew, nil) }
        return (nil, retrySetup)
    }

    private(set) var retry: Submission?

    public init(text: String = "", attachments: [ComposerAttachment] = [], now: @escaping @Sendable () -> Date = { Date() }) {
        self.text = text
        self.attachments = attachments
        self.now = now
        self.typed = now()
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

    public mutating func useForAttempt(_ run: Int) {
        guard !isSending, let retry, retry.run != run else { return }
        self.retry = nil
        problem = nil
    }

    public mutating func begin(running: Bool = false, turn: String? = nil, run: Int? = nil,
                               destination: [String?] = [], leadSession: Int? = nil, setup: SendSetup? = nil,
                               crew: LeadMessageCrew? = nil) -> Submission? {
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
        if retry?.destination != destination || retry?.setup != setup || retry?.crew?.board != crew?.board { retry = nil }
        if let previous = retry?.leadSession, previous != 0, previous != leadSession {
            problem = "The Lead conversation changed. Review and edit your message before sending."
            return nil
        }
        let sent = retry ?? Submission(text: text, attachments: attachments, run: run,
                                       key: DirectChatDateParser.makeHex32RequestId(), expectedPredecessor: turn,
                                       leadSession: leadSession, version: version, crew: crew, setup: setup, destination: destination)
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
            editCluster = .none
            if waiting {
                persistHistory()
            } else if let last = earlier.popLast() {
                step(to: last)
                attachments = last.attachments
            } else if let historyKey {
                UserDefaults.standard.removeObject(forKey: historyKey)
            }
            delivered = true
        }
    }
}
