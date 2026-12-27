import SwiftUI
import Testing
@testable import ToolrollApp
import ToolrollCore

@MainActor @Test("Dictation goes to the box on screen, and to the Lead's draft once it is gone")
func dictationFollowsTheBox() {
    let voice = VoiceDictationController.shared
    let profiles = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let store = WorkbenchStore(profileStore: ProfileStore(fileURL: profiles), demoMode: true)
    voice.bind(store: store)
    defer { voice.teardown() }
    store.leadDraft = "For the Lead"
    var words = "Tell"
    let box = UUID(), other = UUID()
    voice.write(into: Binding(get: { words }, set: { words = $0 }), as: box)
    voice.heard("the team", after: words)
    #expect(words == "Tell the team" && store.leadDraft == "For the Lead")
    voice.leave(other)
    voice.heard("the shop", after: "Tell")
    #expect(words == "Tell the shop", "another box closing changes nothing")
    voice.leave(box)
    voice.heard("again", after: store.leadDraft)
    #expect(words == "Tell the shop" && store.leadDraft == "For the Lead again")
}
