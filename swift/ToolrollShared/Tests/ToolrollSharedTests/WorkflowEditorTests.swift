import Foundation
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif
import Testing
@testable import ToolrollShared
@testable import ToolrollSharedUI

/// The text view itself, driven as the keyboard and the menus do.
@MainActor private final class Field {
    let view = WorkflowFillInView.make()
    let edit: WorkflowEdit
    var draft: WorkflowEdit.Draft
    var text: String
    var style = WorkflowFillInStyle(long: true)
    #if os(macOS)
    let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 300, height: 200), styleMask: [.borderless], backing: .buffered, defer: false)
    #else
    let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 300, height: 200))
    let delegate = WorkflowFillInField.Coordinator()
    #endif

    init(_ text: String, long: Bool = true) throws {
        edit = try JSONDecoder().decode(WorkflowEdit.self, from: engineFixture("../workflow-edit"))
        draft = try JSONDecoder().decode(WorkflowEdit.Draft.self, from: Data(#"""
        {"name":"Fix","owner":"sam","start":"a","stages":[{"id":"a","kind":"draft","title":"Write the reply","next":"b"},{"id":"b","kind":"notify","title":"Send a message"}]}
        """#.utf8))
        self.text = text
        style.long = long
        view.frame = CGRect(x: 0, y: 0, width: 300, height: 200)
        view.isEditable = true
        #if os(macOS)
        view.isRichText = true
        view.allowsUndo = true
        window.isReleasedWhenClosed = false
        window.contentView = view
        window.makeFirstResponder(view)
        #else
        view.delegate = delegate
        window.addSubview(view)
        window.isHidden = false
        view.becomeFirstResponder()
        #endif
        view.changed = { [unowned self] in self.text = $0 }
        show()
    }

    func show() { view.show(text, style: style) { [edit, draft] in edit.pieces(of: $0, in: draft) } }
    /// The end of one event, where one step of undo ends.
    func event() { RunLoop.main.run(mode: .default, before: Date()) }
    var count: Int { shown.string.utf16.count }
    var read: String { shown.workflowText(words: true) }

    #if os(macOS)
    var shown: NSAttributedString { view.textStorage! }
    var caret: Int { get { view.selectedRange().location } set { view.setSelectedRange(NSRange(location: newValue, length: 0)) } }
    func select(_ at: Int, _ length: Int) { view.setSelectedRange(NSRange(location: at, length: length)) }
    func type(_ text: String) { for one in text { view.insertText(String(one), replacementRange: NSRange(location: NSNotFound, length: 0)) } }
    func delete() { view.deleteBackward(nil) }
    func cut() -> String {
        let board = NSPasteboard(name: .init("workflow-fill-ins"))
        board.clearContents()
        #expect(view.writablePasteboardTypes == [.string] && view.writeSelection(to: board, type: .string))
        view.deleteBackward(nil)
        return board.string(forType: .string) ?? ""
    }
    func paste(_ text: String) {
        let board = NSPasteboard(name: .init("workflow-fill-ins"))
        board.clearContents()
        board.setString(text, forType: .string)
        #expect(view.readSelection(from: board, type: .string))
    }
    var spoken: String? { view.accessibilityValue() }
    #else
    var shown: NSAttributedString { view.textStorage }
    var caret: Int { get { view.selectedRange.location } set { view.selectedRange = NSRange(location: newValue, length: 0) } }
    func select(_ at: Int, _ length: Int) { view.selectedRange = NSRange(location: at, length: length) }
    func type(_ text: String) { for one in text { view.insertText(String(one)) } }
    func delete() { view.deleteBackward() }
    func cut() -> String {
        let text = view.copied
        view.deleteBackward()
        return text
    }
    /// The journey uses the real pasteboard, which a test without an app has to wait for.
    func paste(_ text: String) { view.insert(text) }
    var spoken: String? { view.accessibilityValue }
    #endif
}

@MainActor private func bytes(_ text: String) -> [UInt8] { Array(text.utf8) }

@MainActor @Test func aFillInIsOneThingToPlacePassAndDelete() throws {
    let field = try Field("{{card.title}}A reply is ready.\n\nSee {{ stage.a }} and {{card.titel}}.")
    let original = field.text
    #expect(field.read == "the requestA reply is ready.\n\nSee the draft from Write the reply and {{card.titel}}.")
    #expect(field.spoken == field.read)
    field.caret = 1
    field.type(" ")
    #expect(field.text == "{{card.title}} A reply is ready.\n\nSee {{ stage.a }} and {{card.titel}}.")
    field.caret = 1
    field.delete()
    #expect(field.text == " A reply is ready.\n\nSee {{ stage.a }} and {{card.titel}}.", "One press deletes all of it")
    for _ in 0..<8 where bytes(field.text) != bytes(original) { field.view.undoManager?.undo() }
    #expect(bytes(field.text) == bytes(original))
    #expect(field.read.hasPrefix("the requestA reply"))
    for _ in 0..<8 where field.view.undoManager?.canRedo == true { field.view.undoManager?.redo() }
    #expect(field.text == " A reply is ready.\n\nSee {{ stage.a }} and {{card.titel}}.")
}

@MainActor @Test func showingAndTypingKeepEveryByte() throws {
    for text in ["", "{{note}}", "{{card.title}}{{card.title}}", "Two\n\nlines\n", "\r\n{{note}}\r\n", "👩‍👩‍👧{{card.email}}🇫🇷 cafe\u{301}{{note}}\u{301}",
                 "{{stage.gone}} {{secret.KEY}} {{ }} {{", "a\u{FFFC}b{{note}}", "日本語{{card.description}}。\u{2028}x"] {
        for long in [true, false] {
            let field = try Field(text, long: long)
            #expect(bytes(field.view.saved) == bytes(text) && bytes(field.text) == bytes(text))
            for at in 0...field.count {
                // Between the halves of an emoji there is no caret.
                field.caret = at
                guard field.caret == at, (field.shown.string as NSString).rangeOfComposedCharacterSequences(for: NSRange(location: at, length: 0)).length == 0 else { continue }
                field.type("x")
                #expect(field.text.utf8.count == text.utf8.count + 1 && bytes(field.text.replacing("x", with: "", maxReplacements: 1)) == bytes(text) || text.contains("x"), "x at \(at) in “\(text)”")
                field.delete()
                #expect(bytes(field.text) == bytes(text), "back from \(at) in “\(text)”")
            }
        }
    }
}

@MainActor @Test func copiedPastedAndUndoneNothingIsLost() throws {
    let field = try Field("Dear {{card.email}},\n{{stage.a}}\nThanks")
    let original = field.text
    field.select(5, 5)
    #expect(field.cut() == "{{card.email}},\n{{stage.a}}\n")
    #expect(field.text == "Dear Thanks")
    field.caret = field.count
    field.paste(": {{ stage.a }} {{oops}}\n{{card.email}}")
    #expect(field.text == "Dear Thanks: {{ stage.a }} {{oops}}\n{{card.email}}")
    #expect(field.read == "Dear Thanks: the draft from Write the reply {{oops}}\nthe address in the request")
    field.select(0, field.count)
    field.type("z")
    #expect(field.text == "z")
    for _ in 0..<12 where bytes(field.text) != bytes(original) { field.view.undoManager?.undo() }
    #expect(bytes(field.text) == bytes(original))
    #expect(field.read == "Dear the address in the request,\nthe draft from Write the reply\nThanks")
}

@MainActor @Test func insertPutsAFillInAtTheCaret() throws {
    let field = try Field("Re:order", long: false)
    let offered = field.edit.fillIns(at: "b", in: field.draft)
    let request = try #require(offered.first), reply = try #require(offered.last)
    field.caret = 3
    field.view.insert(request)
    #expect(field.text == "Re: {{card.title}} order", "Apart from the words beside it")
    field.type("!")
    #expect(field.text == "Re: {{card.title}} !order")
    field.caret = 5
    field.event()
    field.view.insert(reply)
    field.event()
    #expect(field.text == "Re: {{card.title}} {{stage.a}} !order")
    field.view.undoManager?.undo()
    #expect(field.text == "Re: {{card.title}} !order")
    // Typed out by hand it is the same thing.
    field.caret = field.count
    field.type(" {{note}}")
    #expect(field.text == "Re: {{card.title}} !order {{note}}" && field.read == "Re: the request !order the latest note")
    field.type("{{nope}}")
    #expect(field.read.hasSuffix("{{nope}}") && field.text.hasSuffix("{{nope}}"))
    // One line stays one, and an address gets no spaces.
    field.paste("a\nb")
    #expect(field.text.hasSuffix("{{nope}}a b"))
    let address = try Field("https://example.com/orders/new", long: false)
    address.style.spaced = false
    address.show()
    address.caret = 27
    address.view.insert(request)
    #expect(address.text == "https://example.com/orders/{{card.title}}new")
    let raw = try Field("{\"a\": \"{{note}}\"}")
    raw.style.raw = true
    raw.view.show("{\"a\": \"\"}", style: raw.style) { [.text($0)] }
    raw.caret = 7
    raw.view.insert(request)
    #expect(raw.text == "{\"a\": \"{{card.title}}\"}" && raw.read == raw.text, "Details shows what is saved")
}

@MainActor @Test func aPastedPictureMarkIsLeftOutAndTheRestIsKept() throws {
    let field = try Field("See {{stage.a}}")
    field.caret = field.count
    field.paste(" and \u{FFFC}{{note}}\u{FFFC} too")
    #expect(field.text == "See {{stage.a}} and {{note}} too")
}

@MainActor @Test func aRenamedStepIsSaidAgainWithoutAChange() throws {
    let field = try Field("From {{stage.a}}")
    #if os(macOS)
    field.window.makeFirstResponder(nil)
    #else
    field.view.resignFirstResponder()
    #endif
    var changes = 0
    field.view.changed = { _ in changes += 1 }
    field.draft.stages[0]["title"] = .string("Apology")
    field.show()
    #expect(field.read == "From the draft from Apology" && field.view.saved == "From {{stage.a}}" && changes == 0)
    #expect(field.view.height(for: 300) < field.view.height(for: 60) && field.view.height(for: 60) > 0)
}

#if os(macOS)
@MainActor @Test func theMacsOwnEditingKeysLoseNoFillIn() throws {
    let text = "ab {{note}} cd {{stage.a}} ef"
    for keys: (Field) -> Void in [
        { $0.view.deleteToEndOfParagraph(nil); $0.view.yank(nil) },
        { $0.view.moveRight(nil); $0.view.transpose(nil) },
        { $0.view.selectAll(nil); $0.view.uppercaseWord(nil) },
        { $0.view.deleteWordBackward(nil); $0.event(); $0.view.undoManager?.undo() },
        { $0.view.moveWordRight(nil); $0.view.deleteToBeginningOfLine(nil); $0.view.yank(nil) },
    ] {
        let field = try Field(text)
        field.caret = 3
        keys(field)
        field.event()
        #expect(field.text.contains("{{note}}") && field.text.contains("{{stage.a}}"), "\(field.text)")
        #expect(!field.text.contains("\u{FFFC}"))
        #expect(field.view.saved == field.text)
    }
}
#endif

#if os(macOS)
@MainActor private final class Typed: ObservableObject {
    let edit: WorkflowEdit
    @Published var draft: WorkflowEdit.Draft
    @Published var open: WorkflowWord?
    init(_ edit: WorkflowEdit, _ draft: WorkflowEdit.Draft) { self.edit = edit; self.draft = draft }
}

private struct TypedSentence: View {
    @ObservedObject var typed: Typed
    var body: some View {
        let step = typed.draft.stages[0]
        WorkflowSentenceView(parts: typed.edit.sentence(of: step, in: typed.draft).parts, step: step.id,
                             words: WorkflowWords(open: $typed.open) { _ in AnyView(Text(verbatim: step["instructions"]?.text ?? "").frame(width: 320, height: 60)) })
            .workflowTaps(nil)
            .frame(width: 400, height: 200)
    }
}

@MainActor @Test func aWordsSettingStaysOpenWhileItIsTyped() async throws {
    let edit = try JSONDecoder().decode(WorkflowEdit.self, from: engineFixture("../workflow-edit"))
    let steps = #"{"name":"Fix","owner":"sam","start":"a","stages":[{"id":"a","kind":"task","title":"Build something","instructions":"{{card.title}}"}]}"#
    let typed = Typed(edit, try JSONDecoder().decode(WorkflowEdit.Draft.self, from: Data(steps.utf8)))
    let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 400, height: 200), styleMask: [.borderless], backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false
    let host = NSHostingView(rootView: TypedSentence(typed: typed))
    window.contentView = host
    window.orderBack(nil)
    defer { window.childWindows?.forEach { $0.close() }; window.close() }
    func popover(turns: Int = 400, _ ready: (NSWindow?) -> Bool) async -> NSWindow? {
        for _ in 0..<turns where !ready(window.childWindows?.first { $0.isVisible }) {
            host.layoutSubtreeIfNeeded()
            try? await Task.sleep(for: .milliseconds(5))
        }
        return window.childWindows?.first { $0.isVisible }
    }
    _ = await popover { _ in host.fittingSize.width > 0 }
    typed.open = WorkflowWord(step: "a", path: "instructions")
    let first = try #require(await popover { $0 != nil })
    // One word, two, a sentence of its own, only a fill-in, nothing at all and back again.
    let shapes = ["F", "Fi", "Fix", "Fix ", "Fix t", "Fix the b", "Fix the bug. Then stop", "", "{{card.title}}", "{{card.title}} F", "fix {{note}}", "A", "Add a line\nand more"]
    for words in shapes {
        typed.draft.stages[0]["instructions"] = .string(words)
        _ = await popover(turns: 20) { $0 !== first }
        #expect(window.childWindows?.first { $0.isVisible } === first && typed.open != nil, "after “\(words)”")
    }
}
#endif
