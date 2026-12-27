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
    nonisolated(unsafe) private static let fillIn = /\{\{\s*(card\.(?:title|description|email|source)|note|secret\.[A-Z][A-Z0-9_]*|stage\.[a-z0-9\-]+(?:\.(?:items|report))?)\s*\}\}/
        .matchingSemantics(.unicodeScalar)
    nonisolated(unsafe) private static let inBraces = /\{\{[^}]*\}\}/
    nonisolated(unsafe) private static let ofStep = /\{\{\s*stage\.[^}]*\}\}/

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

    /// What there is to fill in at a step: the request, and what each step before it hands on, the nearest first.
    public func fillIns(at step: String, in draft: Draft) -> [WorkflowFillIn] {
        var leads: [String: [String]] = [:]
        for stage in draft.stages {
            for path in stage.links {
                if case .string(let id) = stage[path], !id.isEmpty { leads[id, default: []].append(stage.id) }
            }
        }
        var before = leads[step] ?? [], seen: Set = [step], found: [String] = []
        while !before.isEmpty {
            let id = before.removeFirst()
            guard seen.insert(id).inserted else { continue }
            before += leads[id] ?? []
            guard let stage = draft.step(id), let hands = kind(of: stage)?.block?.hands else { continue }
            found += ["stage." + id] + hands.map { "stage." + id + "." + $0 }
        }
        let order = draft.ordered.map(\.id)
        return (["card.title", "card.description", "card.email", "note"] + found).compactMap { name in
            words(for: name, in: draft, order: order).map { .init(raw: "{{" + name + "}}", words: $0) }
        }
    }

    /// Nothing when it names a step that isn't there, or something that step doesn't hand on.
    private func words(for name: String, in draft: Draft, order: [String]? = nil) -> String? {
        let parts = name.split(separator: ".").map(String.init)
        switch name {
        case "card.title": return "the request"
        case "card.description": return "the request’s details"
        case "card.email": return "the address in the request"
        case "card.source": return "where the request came from"
        case "note": return "the latest note"
        case _ where parts[0] == "secret": return "a saved key"
        default:
            guard let step = draft.step(parts[1]) else { return nil }
            let part = parts.count > 2 ? parts[2] : nil
            if let part, let block = kind(of: step)?.block, block.hands?.contains(part) != true { return nil }
            let made = part == "items" ? "findings" : (part == nil ? "" : "whole ") + made(by: step)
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
        var said = "", afterFillIn = false
        for piece in pieces(of: text, in: draft) {
            switch piece {
            case .fillIn(let fillIn):
                if said.last.map({ $0.isLetter || $0.isNumber || $0 == ":" }) == true { said += " " }
                said += fillIn.words
                afterFillIn = true
            case .text(let text):
                let text = !text.contains("{{") ? text
                    : text.replacing(Self.ofStep, with: "what an earlier step made").replacing(Self.inBraces, with: "a detail")
                if afterFillIn, text.first.map({ $0.isLetter || $0.isNumber }) == true { said += " " }
                said += text
                afterFillIn = false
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
