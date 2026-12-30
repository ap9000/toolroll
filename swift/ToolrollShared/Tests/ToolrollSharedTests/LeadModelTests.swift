import Foundation
import Testing
@testable import ToolrollShared
@testable import ToolrollSharedUI

@Test("Lead choices preserve names and identity across catalog versions")
func leadModelList() throws {
    let options = try JSONDecoder().decode([LeadModel].self, from: Data(#"""
    [{"value":"old","label":"Astra · Pro · $2","name":"Astra · Pro","earlier":true,"efforts":["high"]},
     {"value":"now","label":"Astra","name":"Astra","efforts":["low","high","persistent"]},
     {"value":"default","label":"Default","earlier":true}]
    """#.utf8))
    let groups: [LeadModelGroup] = [
        .init("a", "Agent A", options + options),
        .init("b", "Agent B", [.init(label: "B · Special", value: "now")])
    ]
    var saved = LeadSelection(provider: "a", model: "old", effort: "high")
    let list = LeadModelList(groups, current: saved)
    #expect(list.rows.map(\.model.title) == ["Astra · Pro", "Astra", "B · Special"])
    #expect(list.rows.filter(\.selected).map(\.model.value) == ["old"])
    #expect(list.more)
    let full = LeadModelList(groups, current: saved, expanded: true)
    #expect(full.rows.map(\.provider) == ["a", "a", "a", "b"])
    #expect(full.rows.map(\.model.value) == ["old", "now", "default", "now"])
    #expect(!full.more)
    saved.select("a", options[1])
    #expect(saved.effort == "high")
    let small = LeadModelList(groups, current: saved, limit: 1)
    #expect(small.rows.count == 1 && small.rows.first?.selected == true)
    let tight = LeadModelList(groups, current: saved, limit: 2)
    #expect(tight.rows.count == 1 && tight.more)
    var manual = saved
    manual.effort = "auto"
    #expect(manual.notice(previous: saved) == nil)
    saved.effort = "persistent"
    #expect(saved.notice(previous: nil) == LeadModel.warning)
    let previous = saved
    saved.select("b", .init(label: "Retired", value: "gone", efforts: []))
    #expect(saved.effort == "auto")
    #expect(saved.notice(previous: previous) == LeadModel.unavailable)
    #expect(saved.notice(previous: saved) == nil)
    for catalog in [groups, Array(groups.prefix(1)), []] {
        let missing = LeadModelList(catalog, current: saved)
        let chosen = try #require(missing.rows.first)
        #expect(chosen.model.title == "gone" && chosen.selected && !chosen.available)
    }
    let legacy = LeadModelList([.init("b", "Agent B", [
        .init(label: "B · Special", value: "now"), .init(label: "Default", value: "default")
    ])], current: nil, limit: 1)
    #expect(legacy.rows.map(\.model.title) == ["B · Special", "Default"])
    #expect(!legacy.more)
}

@Test("Legacy catalog labels keep the complete model name")
func leadModelNames() {
    for suffix in [" · $1.5 / $7.5 per 1M tokens", " · free", " · price not listed", " · free / $1 per 1M tokens", ""] {
        for badge in ["", " · New"] {
            let model = LeadModel(label: "Old · Pro" + suffix + badge, value: "old")
            #expect(model.title == "Old · Pro")
        }
    }
    #expect(LeadModel(label: "Old · freestyle", value: "x").title == "Old · freestyle")
    #expect(LeadModel(label: "Ignored", value: "x", name: "Real · New").title == "Real · New")
}

@Test("Lead choices remain distinct and recover from failed saves without accepting stale reads")
@MainActor func leadModelPresentation() {
    for (provider, logo) in [("anthropic-api", "claude"), ("openai-api", "codex"), ("google", "gemini"),
                             ("gemini-subscription", "gemini"), ("openrouter-api", "openrouter"), ("codex", "codex")] {
        #expect(LeadModel.logo(for: provider) == logo)
    }
    let groups = [
        LeadModelGroup("a", "First", [.init(label: "Pro · free", value: "a1"),
                                      .init(label: "Pro · $1", value: "a2", earlier: true)]),
        LeadModelGroup("b", "Second", [.init(label: "Pro", value: "b1")])
    ]
    #expect(LeadModel.titles(groups[0].options, showPrices: true) == ["Pro · free (a1)", "Pro · $1 (a2)"])
    let old = LeadSelection(provider: "a", model: "a1", effort: "high")
    let next = LeadSelection(provider: "a", model: "a2", effort: "auto")
    var picker = LeadPickerState<[LeadModelGroup]>()
    picker.failed("Offline")
    #expect(picker.needsReload && picker.read == nil)
    picker.loaded(groups, revision: 1)
    let started = picker.beginSave(next, revision: 1)
    #expect(started)
    let overlap = picker.beginSave(old, revision: 1)
    #expect(!overlap)
    let saving = LeadModelList(groups, current: old, pending: picker.pending)
    #expect(saving.rows.first?.saving == true && saving.rows.first?.model.value == "a2")
    #expect(!saving.rows.contains { $0.selected })
    #expect(saving.rows.first?.title == "Pro (a2)")
    picker.refreshing()
    #expect(picker.pending == next && !picker.ready(1))
    picker.loaded(groups, revision: 2, failure: "Save failed")
    #expect(picker.problem == "Save failed" && !picker.needsReload && picker.pending == nil)
    let retry = LeadModelList(picker.read ?? [], current: old, expanded: true)
    #expect(retry.rows.map(\.title) == ["Pro (a1)", "Pro (a2)", "Pro"])
    #expect(retry.rows.map(\.spoken) == ["First, Pro (a1)", "First, Pro (a2)", "Second, Pro"])
    #expect(retry.rows.first?.selected == true)
    let stale = picker.beginSave(next, revision: 1)
    #expect(!stale)
    let accepted = picker.beginSave(next, revision: 2)
    #expect(accepted)
    func menu(_ reload: (@MainActor () -> Void)?) -> LeadModelMenu {
        LeadModelMenu(groups, digest: nil, current: old, unavailable: false, working: false,
                      presented: .constant(true), failure: picker.problem, ready: false,
                      needsReload: picker.needsReload, reload: reload) { _ in }
    }
    #expect(menu(nil).failure != nil)
    #expect(menu({}).failure == nil)
    picker.failed("Read failed")
    let online = menu({}), offline = menu(nil)
    #expect(online != offline)
    #expect(online == menu({}))
    #expect(offline == menu(nil))
    #expect(picker.read != nil && picker.needsReload && !picker.beginSave(old, revision: 2))
    picker.refreshing()
    #expect(picker.problem == nil && !picker.ready(2))
    picker.loaded(groups, revision: 3)
    #expect(picker.problem == nil && picker.beginSave(old, revision: 3))
    picker.connectionLost()
    #expect(picker.pending == nil && !picker.loading && picker.problem != nil)
    #expect(picker.needsReload && picker.read?.count == groups.count)
    let premature = picker.beginSave(next, revision: 3)
    #expect(!premature)
    let failure = picker.problem
    picker.refreshing(failure: failure)
    #expect(picker.problem == failure && picker.pending == nil && !picker.ready(3))
    picker.loaded(groups, revision: 4)
    picker.connectionLost()
    #expect(picker.problem == nil)
    let retried = picker.beginSave(old, revision: 4)
    #expect(retried)
}
