import Testing
import ToolrollSharedUI

struct SlashCommandMenuTests {
    @Test func queryActivatesOnlyOnLeadingCommandToken() {
        #expect(SlashCommandItem.query(in: "/") == "")
        #expect(SlashCommandItem.query(in: "/sw") == "sw")
        #expect(SlashCommandItem.query(in: "/model") == "model")
        #expect(SlashCommandItem.query(in: "/swarm brief") == nil)
        #expect(SlashCommandItem.query(in: "/src/app.ts") == nil)
        #expect(SlashCommandItem.query(in: "hello /swarm") == nil)
        #expect(SlashCommandItem.query(in: "") == nil)
    }

    @Test func filterRanksPrefixBeforeSubstring() {
        let catalog = SlashCommandItem.directChatFallback
        let all = SlashCommandItem.filter(catalog, query: "")
        #expect(all.count == catalog.count)

        let sw = SlashCommandItem.filter(catalog, query: "sw")
        #expect(sw.first?.name == "swarm")

        let term = SlashCommandItem.filter(catalog, query: "terminal")
        #expect(term.contains(where: { $0.name == "usage" }))
    }

    @Test func homeCommandsIncludeSwarmAndWorkspaceControlsOnMac() {
        let mac = SlashCommandItem.homeCommands(includeWorkspace: true)
        #expect(mac.contains(where: { $0.name == "swarm" }))
        #expect(mac.contains(where: { $0.name == "terminal" }))
        #expect(mac.contains(where: { $0.name == "canvas" }))

        let ios = SlashCommandItem.homeCommands(includeWorkspace: false)
        #expect(ios.contains(where: { $0.name == "swarm" }))
        #expect(!ios.contains(where: { $0.name == "canvas" }))
    }
}
