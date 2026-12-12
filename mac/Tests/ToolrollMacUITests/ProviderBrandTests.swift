import AppKit
import Testing
@testable import ToolrollApp

@MainActor
@Test("Every catalog agent has its own decodable vector mark for rows and native menus")
func catalogMarks() throws {
    let providers = ["claude", "codex", "openrouter", "gemini", "opencode", "cursor", "cline", "qwen",
                     "goose", "antigravity", "grok", "copilot", "kiro", "amp", "droid", "pi"]
    var paths = Set<String>()
    for id in providers {
        let path = try #require(ProviderBrandPaths.vectors[id])
        #expect(paths.insert(path).inserted)
        let image = try #require(ProviderBrandGlyph.image(for: id))
        #expect(image.isValid && image.size.width >= 20 && image.size.height >= 20)
    }
    #expect(ProviderBrandGlyph.image(for: "unrecognized") == nil)
}
