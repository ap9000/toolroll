import Foundation
import struct ToolrollShared.HeldKeys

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

    private struct History: Codable, Sendable {
        var text = ""
        var undo: [String] = []
        var redo: [String] = []
        var saved = Date()
    }
    private var history = History()
    private var historyKey: String?
    private var stepping = false
    private var savable: [String: Bool] = [:]
    private var keys = HeldKeys()
    public private(set) var version = UUID()

    public var text: String {
        didSet {
            if text != oldValue {
                if !stepping {
                    history.undo.append(oldValue)
                    history.redo.removeAll()
                }
                noteKeys()
                edited()
                persistHistory()
            }
        }
    }

    public var mayHoldKey: Bool { !keys.isEmpty }
    public var textMayHoldKey: Bool { keys.mark(text) }

    private mutating func noteKeys() {
        let before = keys
        keys.note(text)
        if keys != before { savable = [:] }
    }

    private mutating func forgetKeys() {
        keys = HeldKeys()
        savable = [:]
        noteKeys()
    }

    private mutating func persistHistory() {
        history.text = text
        history.saved = Date()
        while history.undo.count > 40 || history.undo.reduce(0, { $0 + $1.utf8.count }) > 128_000 {
            history.undo.removeFirst()
        }
        guard let historyKey else { return }
        let kept = withoutKeys(history)
        if kept.text == history.text, let data = try? JSONEncoder().encode(kept) {
            UserDefaults.standard.set(data, forKey: historyKey)
        } else {
            UserDefaults.standard.removeObject(forKey: historyKey)
        }
    }

    private mutating func withoutKeys(_ all: History) -> History {
        var checked: [String: Bool] = [:]
        let keys = keys
        func safe(_ words: String) -> Bool {
            let answer = checked[words] ?? savable[words] ?? !keys.mark(words)
            checked[words] = answer
            return answer
        }
        var kept = all
        kept.undo = all.undo.filter(safe)
        kept.redo = all.redo.filter(safe)
        if !safe(all.text) { kept.text = "" }
        savable = checked
        return kept
    }

    public mutating func cutKey(leaving rest: String) {
        text = rest
        history.undo = []
        history.redo = []
        if !keys.mark(text) { forgetKeys() }
        persistHistory()
    }

    public mutating func restoreHistory(key: String) {
        guard historyKey != key, !isSending, !isQueued, retry == nil else { return }
        let switching = historyKey != nil
        historyKey = key
        guard switching || (text.isEmpty && attachments.isEmpty) else { persistHistory(); return }
        guard attachments.isEmpty else { return }
        keys = HeldKeys()
        savable = [:]
        var saved = History()
        if let data = UserDefaults.standard.data(forKey: key),
           let prior = try? JSONDecoder().decode(History.self, from: data),
           Date().timeIntervalSince(prior.saved) < 7 * 86400 {
            saved = withoutKeys(prior)
        }
        history = saved
        stepping = true
        text = saved.text
        stepping = false
        if UserDefaults.standard.object(forKey: key) != nil { persistHistory() }
    }

    public mutating func stepHistory(redo: Bool) {
        guard !isSending, !isQueued else { return }
        stepping = true
        defer { stepping = false }
        if redo, let next = history.redo.popLast() {
            history.undo.append(text)
            text = next
        } else if !redo, let previous = history.undo.popLast() {
            history.redo.append(text)
            text = previous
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
        keys.note(text)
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

    public mutating func finish(_ sent: Submission, error: String?) {
        guard sending == sent else { return }
        sending = nil
        guard text == sent.text, attachments == sent.attachments else {
            problem = error
            return
        }
        if let error {
            retry = sent
            problem = error
        } else {
            text = ""
            attachments = []
            history = History()
            forgetKeys()
            if let historyKey { UserDefaults.standard.removeObject(forKey: historyKey) }
            delivered = true
        }
    }
}
