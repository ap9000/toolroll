import Foundation
import Testing
@testable import ToolrollCore

private let demoFlowURL = URL(fileURLWithPath: #filePath)
    .deletingLastPathComponent()
    .appendingPathComponent("Fixtures/flow-view-demo.json")

private func card(_ json: String) throws -> FlowDecisionCard {
    try JSONDecoder().decode(FlowDecisionCard.self, from: Data(json.utf8))
}

private let base = #""id":9,"title":"Pick a reply","description":null,"stage":"s","state":"active","waiting":"Waiting for you","outputs":[]"#

@Test("A real flow page decodes, and its waiting draft card asks the viewer to decide")
func demoFlowDecodes() throws {
    let view = try JSONDecoder().decode(FlowDecisionView.self, from: Data(contentsOf: demoFlowURL))
    #expect(view.flow.id == 3)
    #expect(view.flow.href == "/flows/3")
    let refund = try #require(view.cards.first { $0.id == 6 })
    #expect(refund.ask == .decide)
    #expect(refund.draft?.text.isEmpty == false)
    let done = try #require(view.cards.first { $0.id == 5 })
    #expect(done.ask == .none)
}

@Test("Options are chosen on the visit they were sent on; a question or a browser wait opens the flow page")
func asksMapToControls() throws {
    let choose = try card("{\(base),\"canDecide\":false,\"choose\":{\"entry\":12,\"title\":\"t\",\"summary\":\"\",\"person\":\"alex\",\"mine\":true,\"options\":[{\"choice\":0,\"label\":\"Refund\"},{\"choice\":1,\"label\":\"Decline\"}]}}")
    guard case .choose(let picked) = choose.ask else { Issue.record("expected choose"); return }
    #expect(picked.entry == 12)
    #expect(picked.options.map(\.label) == ["Refund", "Decline"])

    let reply = try card("{\(base),\"canDecide\":false,\"choose\":{\"entry\":4,\"title\":\"t\",\"summary\":\"\",\"person\":\"alex\",\"mine\":true,\"options\":[]}}")
    guard case .reply = reply.ask else { Issue.record("expected reply"); return }

    let someoneElse = try card("{\(base),\"canDecide\":false,\"choose\":{\"entry\":4,\"title\":\"t\",\"summary\":\"\",\"person\":\"sam\",\"mine\":false,\"options\":[{\"choice\":0,\"label\":\"A\"}]}}")
    #expect(someoneElse.ask == .none)

    let question = try card("{\(base),\"canDecide\":true,\"question\":{\"question\":\"Run the migration?\",\"mine\":true}}")
    guard case .elsewhere = question.ask else { Issue.record("a subagent question must not be answered natively yet"); return }

    let browser = try card("{\(base),\"canDecide\":true,\"browserWait\":true}")
    guard case .elsewhere = browser.ask else { Issue.record("browser use must be allowed on the flow page"); return }
}

@Test("Only a flow card link opens a native decision")
func flowCardLinks() {
    #expect(flowCardRef(href: "/flows/3?card=6")?.flow == 3)
    #expect(flowCardRef(href: "/flows/3?card=6")?.card == 6)
    #expect(flowCardRef(href: "/flows/3") == nil)
    #expect(flowCardRef(href: "/t/fix-payout?card=6") == nil)
    #expect(flowCardRef(href: "/flows/x?card=6") == nil)
    #expect(flowCardRef(href: nil) == nil)
}
