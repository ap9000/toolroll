import Foundation

/// A place in a step's text that Toolroll fills in when it runs. It is saved as `raw` and read as `words`.
public struct WorkflowFillIn: Hashable, Sendable {
    /// Exactly as it is saved, spaces and all.
    public let raw: String
    public let words: String
}

public enum WorkflowTextPiece: Equatable, Sendable {
    case text(String), fillIn(WorkflowFillIn)
    public var raw: String {
        switch self {
        case .text(let text): text
        case .fillIn(let fillIn): fillIn.raw
        }
    }
}

extension WorkflowEdit {
    nonisolated(unsafe) private static let fillIn = /\{\{\s*(card\.(?:title|description|email|source)|note|stage\.[a-z0-9\-]+(?:\.(?:items|report|brief|decisions|chosenOption|canvasPage|findings|verdict|approvalDigest|artifact))?)\s*\}\}/
        .matchingSemantics(.unicodeScalar)
    nonisolated(unsafe) private static let inBraces = /\{\{[^}]*\}\}/
    nonisolated(unsafe) private static let ofStep = /\{\{\s*stage\.[a-z0-9\-]+(?:\.(?:items|report|brief|decisions|chosenOption|canvasPage|findings|verdict|approvalDigest|artifact))?\s*\}\}/
    nonisolated(unsafe) private static let ofTemplate = /\{\{\s*param\.[^}]*\}\}/

    static func withoutFillIns(_ text: String) -> String { text.contains("{{") ? text.replacing(inBraces, with: "") : text }

    /// The text and its fill-ins, in order. Joined again they are the same bytes. Anything else in braces, a misspelt
    /// fill-in or one of a step that is gone too, stays text so it can be seen and put right.
    public func pieces(of text: String, in draft: Draft) -> [WorkflowTextPiece] {
        guard text.utf8.contains(UInt8(ascii: "{")) else { return [.text(text)] }
        var pieces: [WorkflowTextPiece] = []
        var from = text.startIndex
        for match in text.matches(of: Self.fillIn) {
            guard let words = words(for: String(match.1), in: draft) else { continue }
            if from < match.range.lowerBound { pieces.append(.text(String(text[from..<match.range.lowerBound]))) }
            pieces.append(.fillIn(.init(raw: String(match.0), words: words)))
            from = match.range.upperBound
        }
        if from < text.endIndex || pieces.isEmpty { pieces.append(.text(String(text[from...]))) }
        return pieces
    }

    /// What there is to fill in at a step: the request, and what each step before it hands on, the nearest first. A step
    /// that only comes before in a way that makes nothing isn't one of them.
    public func fillIns(at step: String, in draft: Draft) -> [WorkflowFillIn] {
        var paths = WorkflowPaths(draft.sketches(self), from: beginSteps.union([draft.start])), leads: [String: [String]] = [:]
        for stage in paths.steps {
            for way in stage.ways.on { leads[way.to, default: []].append(stage.step.id) }
        }
        var before = leads[step] ?? [], seen: Set = [step], found: [String] = []
        while !before.isEmpty {
            let id = before.removeFirst()
            guard seen.insert(id).inserted else { continue }
            before += leads[id] ?? []
            guard let made = paths.place[id], let here = paths.place[step], paths.after(made)[here],
                  let hands = kind(of: paths.steps[made].step)?.block?.hands else { continue }
            found += ["stage." + id] + hands.map { "stage." + id + "." + $0 }
        }
        let order = draft.ordered.map(\.id)
        return (["card.title", "card.description", "card.email", "note"] + found).compactMap { name in
            words(for: name, in: draft, order: order).map { .init(raw: "{{" + name + "}}", words: $0) }
        }
    }

    /// Nothing when it names a step that isn't there, or something that step doesn't hand on.
    func words(for name: String, in draft: Draft, order: [String]? = nil) -> String? {
        let parts = name.split(separator: ".").map(String.init)
        switch name {
        case "card.title": return "the request"
        case "card.description": return "the request’s details"
        case "card.email": return "the address in the request"
        case "card.source": return "where the request came from"
        case "note": return "the latest note"
        default:
            guard let step = draft.step(parts[1]) else { return nil }
            let part = parts.count > 2 ? parts[2] : nil
            if let block = kind(of: step)?.block {
                guard let hands = block.hands, part.map(hands.contains) ?? true else { return nil }
            }
            let partLabel: [String: String] = [
                "items": "findings",
                "brief": "brief",
                "decisions": "decisions",
                "chosenOption": "chosen option",
                "canvasPage": "canvas page",
                "findings": "findings",
                "verdict": "verdict",
                "approvalDigest": "approval digest",
                "artifact": "artifact",
            ]
            let made: String
            if let part, let label = partLabel[part] {
                made = label
            } else {
                made = (part == nil ? "" : "whole ") + self.made(by: step)
            }
            return "the " + place(of: step, in: draft, order) + made + (isNamed(step) ? " from " + step.title : "")
        }
    }

    private func made(by step: WorkflowValue) -> String {
        let gives = gives(step)?.lowercased() ?? "result"
        // A wait gives the request again. "The request" is what came in.
        return gives == "request" ? "result" : gives
    }

    /// "second" for the second of two steps that would read the same, in the order they stand.
    private func place(of step: WorkflowValue, in draft: Draft, _ order: [String]?) -> String {
        let named = isNamed(step)
        func same(_ other: WorkflowValue) -> Bool {
            other["kind"] == step["kind"] && isNamed(other) == named && (!named || other.title == step.title)
        }
        let alike = Set(draft.stages.filter(same).map(\.id))
        guard alike.count > 1, let index = (order ?? draft.ordered.map(\.id)).filter(alike.contains).firstIndex(of: step.id) else { return "" }
        let places = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"]
        return (places.indices.contains(index) ? places[index] : "no. \(index + 1)") + " "
    }

    /// Text with each fill-in said as what it stands for, on one line, cut to what a block has room for.
    public func plain(_ text: String, _ draft: Draft, room: Int = 80) -> String {
        var said = "", afterFillIn = false, newLine = false
        func add(_ words: String, fillIn: Bool = false) {
            guard let first = words.first(where: { !$0.isWhitespace }) else { said += words; return }
            func isWord(_ one: Character?) -> Bool { one.map { $0.isLetter || $0.isNumber } == true }
            let last = said.last { !$0.isWhitespace }
            if isWord(last), newLine || fillIn && afterFillIn {
                // Lines and fill-ins that follow one another would run together.
                while said.last?.isWhitespace == true { said.removeLast() }
                said += first.isUppercase ? "… " : fillIn || afterFillIn ? ", " : " "
            } else if newLine || fillIn && (isWord(said.last) || said.last == ":") || afterFillIn && isWord(words.first) { said += " " }
            said += words
            (afterFillIn, newLine) = (fillIn, false)
        }
        for piece in pieces(of: text, in: draft) {
            switch piece {
            case .fillIn(let fillIn): add(fillIn.words, fillIn: true)
            case .text(let text):
                // What Toolroll doesn't fill in goes out as it is written, so it reads that way too.
                let text = !text.contains("{{") ? text
                    : text.replacing(Self.ofStep, with: "what an earlier step made").replacing(Self.ofTemplate, with: "a detail")
                for (index, line) in text.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline).enumerated() {
                    if index > 0 { newLine = true }
                    add(String(line))
                }
            }
        }
        let words = said.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        guard words.count > room else { return words }
        let cut = words.prefix(room)
        return String(cut[..<(cut.lastIndex(of: " ") ?? cut.endIndex)]).trimmingCharacters(in: .punctuationCharacters) + "…"
    }
}

public enum WorkflowTyping {
    /// What typing or pasting leaves in a setting. One that has several lines keeps every break. In a one-line setting
    /// Return only ends the typing, and a pasted text of several lines becomes one.
    public static func kept(_ typed: String, was: String, long: Bool) -> String {
        guard !long, !was.contains(where: \.isNewline), typed.contains(where: \.isNewline) else { return typed }
        if typed.filter({ !$0.isNewline }) == was { return was }
        return typed.split(whereSeparator: \.isNewline).joined(separator: " ")
    }
}
