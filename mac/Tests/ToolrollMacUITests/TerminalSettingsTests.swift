import AppKit
import Testing
import ToolrollCore
@testable import ToolrollApp

@MainActor
func terminalReviewFixture(over base: TerminalSettings, source: String) throws -> TerminalImportReview {
    let temporary = try #require(realpath(FileManager.default.temporaryDirectory.path, nil))
    defer { free(temporary) }
    let file = URL(fileURLWithPath: String(cString: temporary)).appendingPathComponent(UUID().uuidString)
    try Data(source.utf8).write(to: file, options: .withoutOverwriting)
    defer { try? FileManager.default.removeItem(at: file) }
    return try TerminalImportReview(file: file, over: base)
}

@MainActor
@Test("Terminal import applies only the reviewed file snapshot and preserves unrelated preferences")
func terminalSettingsReview() throws {
    _ = NSApplication.shared
    let name = UUID().uuidString
    let defaults = try #require(UserDefaults(suiteName: name))
    defer { defaults.removePersistentDomain(forName: name) }
    defaults.set("right", forKey: TerminalOptionAsMeta.preferenceKey)
    let base = TerminalSettings.load(from: defaults)
    #expect(base.optionAsMeta == .right)
    let dark = try #require(TerminalSettings.themeNames(dark: true).first)
    let source = """
    theme = \(dark)
    font-size = 13.5
    window-padding-y = 99
    env = PRIVATE=hidden
    command = hidden
    """
    let review = try terminalReviewFixture(over: base, source: source)
    #expect(TerminalSettings.load(from: defaults) == base)
    #expect(review.ignored == ["command", "env"])
    #expect(review.rows.map(\.value) == ["\(13.5.formatted()) pt", "32 pt", dark, dark])
    let empty = try terminalReviewFixture(over: base, source: "env = hidden")
    #expect(empty.rows.isEmpty)
    try empty.apply(to: defaults)
    #expect(TerminalSettings.load(from: defaults) == base)

    try review.apply(to: defaults)
    let saved = TerminalSettings.load(from: defaults)
    #expect(saved.fontSize == 13.5 && saved.paddingY == 32 && saved.optionAsMeta == .right)
    #expect(saved.choices(dark: false).contains(dark))
    let single = saved.choosing("", dark: false)
    try single.save(to: defaults)
    #expect(single.resolvedTheme(.defaultLight) == .defaultLight)
    #expect(single.resolvedTheme(.defaultDark) == saved.resolvedTheme(.defaultDark))
    #expect(single.useGhosttyTheme && !single.choosing("", dark: true).useGhosttyTheme)
    #expect(throws: TerminalImportReview.Failure.self) { try review.apply(to: defaults) }
    #expect(TerminalSettings.load(from: defaults) == single)
}
