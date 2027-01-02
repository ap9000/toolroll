import AppKit
import SwiftUI
import Testing
import ToolrollCore
import ToolrollSharedUI
import enum ToolrollShared.SharedDemoFixtures
import struct ToolrollShared.CanvasPageDetail
import struct ToolrollShared.CanvasPageHistory
import struct ToolrollShared.NeedRow
import struct ToolrollShared.ForYou
import struct ToolrollShared.ForYouLabels
import struct ToolrollShared.PageEvidence
import struct ToolrollShared.PageEvidenceReply
import struct ToolrollShared.AppearancePreference
import struct ToolrollShared.DirectChatGuardrails
import struct ToolrollShared.TurboRequest
import struct ToolrollShared.DirectChatStepsResponse
import struct ToolrollShared.TurboStep
import struct ToolrollShared.WhatsNew
import struct ToolrollShared.SkillStepSession
import struct ToolrollShared.WorkflowEdit
import struct ToolrollShared.DemoProposal
import enum ToolrollShared.SendSetup
@testable import ToolrollApp
import ToolrollRoadmapUI

@MainActor private func skillStep(_ session: SkillStepSession) -> AnyView {
    AnyView(SkillThreadWorkspaceView(threadTitle: "Reply while offline", workflowSubtitle: "New Feature · Shop",
        upstreamLabel: "Research", upstreamSummary: "Threads are already cached on the phone. Replies aren't.",
        session: session, onPerformAction: { _ in throw CancellationError() }, onRead: { session }, onClose: {}))
}

@MainActor private func crewWork(_ store: WorkbenchStore) -> AnyView {
    AnyView(WorkHomeView(store: store).background(ToolrollPalette.ground))
}

private final class PreviewWindow: NSWindow {
    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect { frameRect }
}

@MainActor
struct CrewRowPicture {
    private let row: CGRect
    private let closed: [UInt8]

    init(_ host: NSView) throws {
        host.window?.layoutIfNeeded()
        host.window?.display()
        CATransaction.flush()
        row = try crewFrame("crew.viewport", in: host)
        let bitmap = try windowBitmap(host, sessions: [])
        closed = try Self.pixels(row, in: bitmap, host: host)
        let pile = try crewFrame("crew.pile", in: host)
        let visible = try Self.hasInk(pile, in: bitmap, host: host)
        try #require(visible, "The closed pile was not drawn")
    }

    private static func pixels(_ rect: CGRect, in bitmap: NSBitmapImageRep, host: NSView) throws -> [UInt8] {
        try pixels(rect, in: bitmap, scale: CGFloat(bitmap.pixelsWide) / host.bounds.width)
    }

    private static func pixels(_ rect: CGRect, in bitmap: NSBitmapImageRep, scale: CGFloat) throws -> [UInt8] {
        let image = try #require(bitmap.cgImage)
        let region = rect.applying(CGAffineTransform(scaleX: scale, y: scale)).integral
        let crop = try #require(image.cropping(to: region))
        var bytes = [UInt8](repeating: 0, count: crop.width * crop.height)
        try bytes.withUnsafeMutableBytes { buffer in
            let context = try #require(CGContext(data: buffer.baseAddress, width: crop.width, height: crop.height,
                                                bitsPerComponent: 8, bytesPerRow: crop.width,
                                                space: CGColorSpaceCreateDeviceGray(), bitmapInfo: 0))
            context.draw(crop, in: CGRect(origin: .zero, size: region.size))
        }
        return bytes
    }

    private static func hasInk(_ rect: CGRect, in bitmap: NSBitmapImageRep, host: NSView) throws -> Bool {
        let values = try pixels(rect, in: bitmap, host: host)
        return Int(values.max() ?? 0) - Int(values.min() ?? 0) > 64
    }

    static func checkModel(in host: NSView, bitmap: NSBitmapImageRep) throws {
        let box = try crewFrame("lead.model", in: host, reading: "GPT-6.3 Astra")
        let side = DesignTokens.spaceLg
        let asset = try #require(ProviderBrandGlyph.image(for: "codex"))
        let reference = HStack(spacing: DesignTokens.spaceXs + 2) {
            Image(nsImage: asset).resizable().scaledToFit().frame(width: side, height: side)
            Text("Astra").font(DesignTokens.typeFootnote.weight(.medium))
        }
        .fixedSize().foregroundStyle(.black).background(.white)
        let renderer = ImageRenderer(content: reference)
        let scale = CGFloat(bitmap.pixelsWide) / host.bounds.width
        renderer.scale = scale
        let image = try #require(renderer.cgImage)
        let template = NSBitmapImageRep(cgImage: image)
        let bounds = CGRect(x: 0, y: 0, width: image.width, height: image.height)
        let origin = CGPoint(x: (box.midX * scale - bounds.midX).rounded(), y: (box.midY * scale - bounds.midY).rounded())
        let parts = bounds.divided(atDistance: (side * scale).rounded(), from: .minXEdge)
        for (name, part) in [("Codex", parts.slice), ("Astra", parts.remainder)] {
            let sample = try pixels(part, in: template, scale: 1)
            var best = 0.0
            for dx in -Int(scale)...Int(scale) {
                for dy in -Int(scale)...Int(scale) {
                    let rect = part.offsetBy(dx: origin.x + CGFloat(dx), dy: origin.y + CGFloat(dy))
                    let actual = try pixels(rect, in: bitmap, scale: 1)
                    best = max(best, similarity(sample, actual))
                }
            }
            try #require(best > 0.65, "Missing \(name) in the model control, match \(best)")
        }
    }

    private static func similarity(_ sample: [UInt8], _ actual: [UInt8]) -> Double {
        guard sample.count == actual.count, !sample.isEmpty,
              Int(actual.max() ?? 0) - Int(actual.min() ?? 0) > 64 else { return 0 }
        func centered(_ bytes: [UInt8]) -> [Double] {
            let mean = bytes.reduce(0.0) { $0 + Double($1) } / Double(bytes.count)
            return bytes.map { Double($0) - mean }
        }
        let a = centered(sample), b = centered(actual)
        let dot = zip(a, b).reduce(0.0) { $0 + $1.0 * $1.1 }
        let norm = a.reduce(0.0) { $0 + $1 * $1 } * b.reduce(0.0) { $0 + $1 * $1 }
        return abs(dot) / max(1, sqrt(norm))
    }

    private func textRegions(in host: NSView) throws -> [(String, CGRect)] {
        let viewport = try crewFrame("crew.viewport", in: host)
        try #require(viewport == row, "Crew row moved from \(row) to \(viewport)")
        let spend = (1.84).formatted(.currency(code: "USD"))
        let labels = ["Codex, problem", "Gemini, working", "Claude, working"]
        var regions: [(String, CGRect)] = []
        for (index, label) in labels.enumerated() {
            let box = try crewFrame("crew.agent.\(index + 1)", in: host, reading: label)
            try #require(row.contains(box), "\(label) at \(box) outside \(row)")
            let text = box.divided(atDistance: DesignTokens.spaceXl + DesignTokens.spaceSm, from: .minXEdge).remainder
            let halves = text.divided(atDistance: text.height / 2, from: .minYEdge)
            regions.append(("\(label) name", halves.slice))
            regions.append(("\(label) state", halves.remainder))
        }
        let cost = try crewFrame("crew.cost", in: host, reading: spend)
        let close = try crewFrame("crew.fan.close", in: host)
        try #require(row.contains(cost) && cost.maxX <= close.minX, "Cost \(cost), close \(close), row \(row)")
        regions.append((spend, cost.divided(atDistance: cost.height / 2, from: .minYEdge).slice))
        return regions
    }

    @discardableResult
    func checkOpened(in host: NSView, capture: () throws -> NSBitmapImageRep) async throws -> NSBitmapImageRep {
        let deadline = ContinuousClock.now.advanced(by: .seconds(5))
        while true {
            let bitmap = try capture()
            let regions = try textRegions(in: host)
            let opened = try Self.pixels(row, in: bitmap, host: host)
            let missing = try regions.compactMap { label, rect -> String? in
                try Self.hasInk(rect, in: bitmap, host: host) ? nil : label
            }
            if opened != closed && missing.isEmpty { return bitmap }
            try #require(ContinuousClock.now < deadline, "Row changed: \(opened != closed), missing ink: \(missing)")
            await Task.yield()
        }
    }
}

@MainActor
@Test("Main and Settings windows draw offscreen with demo data")
func renderWindowsForReview() async throws {
    guard let out = ProcessInfo.processInfo.environment["TOOLROLL_WINDOW_OUT"] else { return }
    let env = ProcessInfo.processInfo.environment
    let theme = try #require(Theme(rawValue: env["TOOLROLL_WINDOW_THEME"] ?? "system"))
    if let engine = env["TOOLROLL_WINDOW_ENGINE"] {
        UserDefaults.standard.register(defaults: [TerminalEngine.preferenceKey: try #require(TerminalEngine(rawValue: engine)).rawValue])
    }
    let only = ProcessInfo.processInfo.environment["TOOLROLL_WINDOW_ONLY"]
    try FileManager.default.createDirectory(atPath: out, withIntermediateDirectories: true)
    #if DEBUG
    if only == "needs" { return try await renderNeeds(in: URL(fileURLWithPath: out)) }
    #endif
    let demoChat = try #require(DemoFixtures.directChatThreads.first)
    let builders = try SharedDemoFixtures.decode("lead-builders", as: LeadChatCard.self)
    #expect(builders.card?.blocks.count == 3)
    let builderMessages = [
        LeadMessage(id: 55, role: "operator", text: "What are you working on?"),
        LeadMessage(id: 56, role: "assistant", text: "", cards: [builders]),
    ]
    var shots: [ReviewShot] = [
        ("activity", CGSize(width: 340, height: 400), { AnyView(ActivityPopover(store: $0)) }, { _ in }),
        ("chat", CGSize(width: 1000, height: 820), { store in
            AnyView(AgentChatView(store: store, thread: demoChat))
        }, { $0.selectChatThread(demoChat.id) }),
        ("main", CGSize(width: 1440, height: 900), { AnyView(MainWorkbenchView(store: $0)) }, { _ in }),
        ("task-page", CGSize(width: 900, height: 820), { AnyView(TaskCockpitView(store: $0)) }, { _ in }),
        ("task-page-wide", CGSize(width: 1440, height: 900), { AnyView(TaskCockpitView(store: $0)) }, { _ in }),
        ("inset-task", CGSize(width: 1440, height: 900), { store in
            AnyView(HStack(spacing: 0) {
                InboxSidebarView(store: store, showsInsetCard: true)
                    .frame(width: 296)
                TaskCockpitView(store: store)
                    .toolrollFloatingInsetSurface(kind: .pane)
                    .padding(.top, 6)
                    .padding(.bottom, 10)
                    .padding(.leading, 4)
                    .padding(.trailing, 10)
            }
            .background(ToolrollPalette.ground))
        }, { store in
            store.selectedTaskId = "t-handoff-rebase"
            store.stepCards = DemoFixtures.steps(for: "t-handoff-rebase", watch: .done)
        }),
        ("inset-chat", CGSize(width: 1440, height: 900), { store in
            AnyView(HStack(spacing: 0) {
                InboxSidebarView(store: store, showsInsetCard: true)
                    .frame(width: 296)
                AgentChatView(store: store, thread: demoChat)
                    .toolrollFloatingInsetSurface(kind: .pane)
                    .padding(.top, 6)
                    .padding(.bottom, 10)
                    .padding(.leading, 4)
                    .padding(.trailing, 10)
            }
            .background(ToolrollPalette.ground))
        }, { store in
            store.selectChatThread(demoChat.id)
        }),
        ("roadmap", CGSize(width: 1100, height: 820), { s in AnyView(RoadmapWorkspaceView(controller: s.roadmapController, onSelectItem: { _ in }, onToggleInspector: {}, onOpenCommandPalette: {}, onOpenTask: { _ in }).background(ToolrollPalette.ground)) }, { _ in }),
        ("workflows", CGSize(width: 460, height: 560), { AnyView(MacWorkflowSheet(store: $0)) }, { _ in }),
        ("workflow-editor", CGSize(width: 1140, height: 720), { AnyView(MacWorkflowSheet(store: $0, workflowID: "returns")) }, { _ in }),
        ("workflow-chain", CGSize(width: 1140, height: 760), { _ in WorkflowSamples.sheet("chain") }, { _ in }),
        ("workflow-say-empty", CGSize(width: 1140, height: 760), { _ in WorkflowSamples.saying("", sent: false) }, { _ in }),
        ("workflow-say-typed", CGSize(width: 1140, height: 760), { _ in WorkflowSamples.saying("Tell the team what came in", sent: false) }, { _ in }),
        ("workflow-say-thinking", CGSize(width: 1140, height: 760), { _ in WorkflowSamples.saying("Tell the team what came in") }, { _ in }),
        ("workflow-say-result", CGSize(width: 1140, height: 960), { _ in WorkflowSamples.saying("Tell the team what came in", reply: "message") }, { _ in }),
        ("workflow-say-address", CGSize(width: 1140, height: 960), { _ in WorkflowSamples.saying("Send it to our hook", reply: "address") }, { _ in }),
        ("workflow-say-question", CGSize(width: 1140, height: 760), { _ in WorkflowSamples.saying("Tell the team in Slack", reply: "question") }, { _ in }),
        ("workflow-say-cant", CGSize(width: 1140, height: 760), { _ in WorkflowSamples.saying("Email each customer", reply: "cant") }, { _ in }),
        ("workflow-answers", CGSize(width: 1280, height: 900), { _ in WorkflowSamples.sheet("answers") }, { _ in }),
        ("workflow-answers-narrow", CGSize(width: 900, height: 1500), { _ in WorkflowSamples.sheet("answers") }, { _ in }),
        ("workflow-wrong", CGSize(width: 1140, height: 760), { _ in WorkflowSamples.sheet("wrong") }, { _ in }),
        ("workflow-long", CGSize(width: 1140, height: 1700), { _ in WorkflowSamples.sheet("long") }, { _ in }),
        ("workflow-steps", CGSize(width: 400, height: 480), { _ in
            let edit = try! WorkflowEdit.example("returns")
            return AnyView(WorkflowStepLibrary(source: edit, spots: edit.spots(in: edit.draft),
                                               spot: edit.spot(after: "receipt", in: edit.draft),
                                               close: {}, choose: { _, _ in })
                .background(ToolrollPalette.paper))
        }, { _ in }),
        ("workflow-review", CGSize(width: 460, height: 560), { store in
            AnyView(MacWorkflowSheet(store: store, card: LeadChatCard(id: 154, kind: "action", label: "Create workflow", workflow: true)))
        }, { _ in }),
        ("fleet", CGSize(width: 1100, height: 820), { AnyView(LiveFleetView(store: $0).background(ToolrollPalette.ground)) }, { _ in }),
        ("archive", CGSize(width: 1100, height: 820), { AnyView(ArchiveView(store: $0).background(ToolrollPalette.ground)) }, { _ in }),
        ("canvas-evidence", CGSize(width: 620, height: 580), { _ in
            AnyView(PageEvidenceView(index: 0, openTask: { _ in }) { reference in
                if reference == "capabilities" { return PageEvidenceReply(scope: String(repeating: "a", count: 64)) }
                return PageEvidenceReply(items: [PageEvidence(.file, title: "cart/Checkout.swift",
                    lines: [.init(.fold, "@@ -38 +38 @@"), .init(.removed, "round(item)"), .init(.added, "round(total)")],
                    commit: "12abc34")])
            })
        }, { _ in }),
        ("canvas-history", CGSize(width: 620, height: 580), { _ in
            let detail = CanvasPageDetail(project: .init(id: "shop", name: "Shop"),
                page: .init(slug: "receipt", path: "docs/pages/receipt.md",
                            frontmatter: .init(title: "Receipts", genre: "note", status: "draft"),
                            digest: "sample", body: "Include the order number and total."),
                canEdit: false, options: [], returns: [])
            return AnyView(CanvasPageHistoryView(detail: detail, read: { CanvasPageHistory.demo($0) },
                changes: { CanvasPageChanges(detail: $0, key: nil) }))
        }, { _ in }),
        ("canvas-edit", CGSize(width: 800, height: 680), { _ in
            let detail = CanvasPageDetail(project: .init(id: "shop", name: "Shop"),
                page: .init(slug: "receipts", path: "docs/pages/receipts.md",
                            frontmatter: .init(title: "Receipts", genre: "note", status: "draft"),
                            digest: "sample", body: "Include the order number and total.\n\n## Discounts\nShow each saving beside its item."),
                canEdit: true, options: [], returns: [])
            return AnyView(CanvasPageWritingSurface(project: "shop", owner: "sample", original: detail,
                save: { _ in throw CancellationError() }, latest: { _ in throw CancellationError() },
                cancel: {}, saved: { _ in }, preview: { Text(verbatim: $0) }, changes: { CanvasPageChanges(detail: $0, key: nil) }))
        }, { _ in }),
        ("canvas", CGSize(width: 1100, height: 820), { AnyView(CanvasWorkspaceView(store: $0).background(ToolrollPalette.ground)) }, { _ in }),
        ("automations", CGSize(width: 1100, height: 820), { AnyView(AutomationsView(store: $0).background(ToolrollPalette.ground)) }, { _ in }),
        ("settings-appearance", CGSize(width: 640, height: 720), { AnyView(AppearanceSettings(store: $0)) }, { _ in }),
        ("settings-agents-form", CGSize(width: 640, height: 720), { s in AnyView(WorkspaceForm { SetupSections(store: s) }) }, { _ in }),
        ("sheet-newtask", CGSize(width: 620, height: 560), { AnyView(NewTaskSheet(store: $0).background(ToolrollPalette.ground)) }, { _ in }),
        ("sheet-newtask-preset", CGSize(width: 520, height: 560), { AnyView(NewTaskSheet(store: $0, preset: "new-feature").background(ToolrollPalette.ground)) },
         { $0.selectedProject = $0.allProjects.first }),
        ("sheet-newtask-several", CGSize(width: 520, height: 560), { AnyView(NewTaskSheet(store: $0)) },
         { $0.selectedProject = $0.taskSource.projects.dropFirst().first?.id }),
        ("sheet-newtask-missing", CGSize(width: 520, height: 560), { AnyView(NewTaskSheet(store: $0)) },
         { $0.selectedProject = $0.taskSource.projects.dropFirst(2).first?.id }),
        ("settings-newtask", CGSize(width: 480, height: 520), { AnyView(NewTaskSettings(source: $0.taskSource, project: $0.allProjects.first)) }, { _ in }),
        ("sheet-pair", CGSize(width: 560, height: 560), { AnyView(PairWorkspaceSheet(store: $0).background(ToolrollPalette.ground)) }, { _ in }),
        ("sheet-fork", CGSize(width: 560, height: 520), { AnyView(ForkTaskSheet(store: $0).background(ToolrollPalette.ground)) }, { _ in }),
        ("flow-decision", CGSize(width: 520, height: 470), { s in
            let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
                .appendingPathComponent("ToolrollCoreTests/Fixtures/flow-view-demo.json")
            let view = try! JSONDecoder().decode(FlowDecisionView.self, from: Data(contentsOf: url))
            let session = FlowDecisionSession(flow: view.flow, card: view.cards.first { $0.id == 6 }!)
            return AnyView(FlowDecisionSheet(store: s, session: session))
        }, { _ in }),
        ("skill-questions", CGSize(width: 960, height: 680), { _ in skillStep(.grillMeExample()) }, { _ in }),
        ("skill-options", CGSize(width: 960, height: 680), { _ in skillStep(.mockABCExample()) }, { _ in }),
        ("whats-new", CGSize(width: 768, height: 680), { _ in
            let sample = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
                .appendingPathComponent("../../../test/fixtures/engine-api/whats-new.json").standardizedFileURL
            let notes = env["TOOLROLL_WINDOW_NOTES"].map { URL(fileURLWithPath: $0) } ?? sample
            return AnyView(WhatsNewView { _ in try JSONDecoder().decode(WhatsNew.self, from: Data(contentsOf: notes)) }
                .foregroundStyle(ToolrollPalette.ink).tint(ToolrollPalette.tint).workspaceTheme())
        }, { _ in }),
        ("home", CGSize(width: 1000, height: 820), { AnyView(WorkHomeView(store: $0).background(ToolrollPalette.ground)) }, { _ in }),
        ("lead", CGSize(width: 1000, height: 820), { AnyView(WorkHomeView(store: $0).background(ToolrollPalette.ground)) }, { $0.openLeadCanvas() }),
        ("shelf-projects", CGSize(width: 1000, height: 820), { AnyView(WorkHomeView(store: $0).background(ToolrollPalette.ground)) }, {
            $0.openLeadCanvas()
            $0.primaryShelf.selection.expanded = true
        }),
        ("shelf-seen", CGSize(width: 1000, height: 820), { AnyView(WorkHomeView(store: $0).background(ToolrollPalette.ground)) }, {
            $0.openLeadCanvas()
            $0.demoShelfSeen = true
            $0.primaryShelf.selection.expanded = true
        }),
        ("shelf-steps", CGSize(width: 1000, height: 820), { AnyView(WorkHomeView(store: $0).background(ToolrollPalette.ground)) }, {
            $0.openLeadCanvas()
            $0.primaryShelf.selection.expanded = true
            $0.primaryShelf.selection.project = "toolroll"
        }),
        ("lead-builders", CGSize(width: 1000, height: 820), { AnyView(WorkHomeView(store: $0).background(ToolrollPalette.ground)) }, {
            LeadWorkFixtures.open($0, builderMessages)
        }),
        ("lead-builders-narrow", CGSize(width: 340, height: 720), { AnyView(InspectorView(store: $0)) }, {
            LeadWorkFixtures.open($0, builderMessages)
            $0.toggleInspector(tab: .lead)
        }),
        ("crew-900", CGSize(width: 900, height: 820), crewWork, { $0.openLeadCanvas() }),
        ("crew-wide", CGSize(width: 1440, height: 900), crewWork, { $0.openLeadCanvas() }),
        ("crew-fan-900", CGSize(width: 900, height: 820), crewWork, { $0.openLeadCanvas() }),
        ("crew-fan-wide", CGSize(width: 1440, height: 900), crewWork, { $0.openLeadCanvas() }),
        ("crew", CGSize(width: 1000, height: 820), crewWork, { $0.openLeadCanvas() }),
        ("crew-card", CGSize(width: 1000, height: 820), crewWork, { $0.openLeadCanvas(); $0.openCrewSample(on: false) }),
        ("crew-line", CGSize(width: 1000, height: 820), crewWork, { $0.openLeadCanvas(); $0.openCrewSample(on: false) }),
        ("crew-answers", CGSize(width: 1000, height: 820), crewWork, { $0.openLeadCanvas(); $0.openCrewSample(on: false) }),
        ("crew-answers-task", CGSize(width: 1000, height: 820), { AnyView(TaskCockpitView(store: $0)) }, { $0.crewSample = "crew-answers" }),
        ("crew-answers-chat", CGSize(width: 1000, height: 820), { AnyView(TaskCockpitView(store: $0)) }, { $0.crewSample = "crew-answers" }),
        ("crew-empty", CGSize(width: 1000, height: 600), crewWork, { $0.openLeadCanvas() }),
        ("crew-loading", CGSize(width: 1000, height: 600), crewWork, { $0.openLeadCanvas() }),
        ("crew-offline", CGSize(width: 1000, height: 820), crewWork, { $0.openLeadCanvas() }),
        ("crew-finished", CGSize(width: 1000, height: 820), crewWork, { $0.openLeadCanvas() }),
        ("crew-viewer", CGSize(width: 1000, height: 820), crewWork, { $0.openLeadCanvas() }),
        ("crew-unknown", CGSize(width: 1000, height: 820), crewWork, { $0.openLeadCanvas() }),
        ("crew-earlier", CGSize(width: 1000, height: 820), crewWork, { $0.openLeadCanvas() }),
        ("crew-off", CGSize(width: 1000, height: 600), crewWork, { $0.openLeadCanvas() }),
        ("crew-narrow", CGSize(width: 340, height: 820), { AnyView(InspectorView(store: $0)) }, {
            $0.openLeadCanvas()
            $0.toggleInspector(tab: .lead)
        }),
        ("lead-past", CGSize(width: 1000, height: 640), { AnyView(WorkHomeView(store: $0).background(ToolrollPalette.ground)) }, { s in s.openLeadCanvas(); s.pastLeadChat = DemoFixtures.pastLeadChat }),
        ("lead-working", CGSize(width: 1000, height: 820), { AnyView(WorkHomeView(store: $0).background(ToolrollPalette.ground)) }, {
            LeadWorkFixtures.open($0, [LeadWorkFixtures.question], live: LeadWorkFixtures.turn(now: "Reading “Fix checkout totals”"),
                                  queued: [LeadQueuedMessage(id: 30, text: "Also check the failing billing test after that.", status: "queued", detail: "Waiting for this answer to finish")])
            $0.workDraftText = "And when can we ship?"
        }),
        ("lead-writing", CGSize(width: 1000, height: 820), { AnyView(WorkHomeView(store: $0).background(ToolrollPalette.ground)) }, {
            LeadWorkFixtures.open($0, [LeadWorkFixtures.question], live: LeadWorkFixtures.turn(
                now: nil, parts: LeadWorkFixtures.checks + [.say(id: "s2", text: "")], text: "**Fix checkout totals** is the only thing waiting", seconds: 125))
        }),
        ("lead-finished", CGSize(width: 1000, height: 820), { AnyView(WorkHomeView(store: $0).background(ToolrollPalette.ground)) }, {
            LeadWorkFixtures.open($0, [LeadWorkFixtures.question, LeadWorkFixtures.answer, LeadWorkFixtures.routine, LeadWorkFixtures.update])
        }),
        ("lead-narrow", CGSize(width: 340, height: 720), { AnyView(InspectorView(store: $0)) }, {
            LeadWorkFixtures.open($0, [LeadWorkFixtures.question, LeadWorkFixtures.answer, LeadWorkFixtures.routine, LeadMessage(id: 20, role: "operator", text: "Can we ship it today?")],
                                  live: LeadWorkFixtures.turn(now: "Reading “Retry failed payments after the bank turns a card down”", parts: [], seconds: 65),
                                  queued: [LeadQueuedMessage(id: 30, text: "Also check the failing billing test after that.", status: "queued", detail: "Waiting for this answer to finish")])
            $0.toggleInspector(tab: .lead)
        }),
        ("lead-overlay", CGSize(width: 560, height: 820), { AnyView(CardOverlayView(store: $0, controller: .shared).background(ToolrollPalette.ground)) }, {
            LeadWorkFixtures.open($0, [LeadWorkFixtures.question], live: LeadWorkFixtures.turn(now: "Reading “Fix checkout totals”"))
        }),
        ("lead-rows", CGSize(width: 760, height: 640), { _ in
            let memory = LeadThreadMemory()
            memory.isOpen("after:10/w1").wrappedValue = true
            memory.isOpen("12/fold").wrappedValue = true
            return AnyView(VStack(alignment: .leading, spacing: 16) {
                LeadMessageRow(message: LeadWorkFixtures.question, memory: memory, wide: true)
                LeadMessageRow(message: LeadWorkFixtures.answer, memory: memory, answer: "after:10", wide: true)
                LeadMessageRow(message: LeadWorkFixtures.routine, memory: memory, wide: true)
                Spacer()
            }.padding(20).background(ToolrollPalette.ground))
        }, { _ in }),
        ("sidebar", CGSize(width: 300, height: 820), { AnyView(InboxSidebarView(store: $0).background(ToolrollPalette.ground)) }, { _ in }),
        ("settings-phone", CGSize(width: 620, height: 240), { _ in
            let now = Date.now.timeIntervalSince1970 * 1000
            return AnyView(Form {
                PhoneSessionRow(phone: .init(device: "demo", name: "Studio iPhone", account: "Alex", session: "demo",
                                             unlocked: now - 180_000, end: now + 720_000)) {}
            }.formStyle(.grouped))
        }, { _ in }),
        ("settings-general", CGSize(width: 820, height: 600), { AnyView(WorkbenchSettings(store: $0)) }, { $0.settingsPane = .general }),
        ("settings-terminal", CGSize(width: 820, height: 600), { AnyView(WorkbenchSettings(store: $0)) }, { $0.settingsPane = .terminal }),
        ("settings-agents", CGSize(width: 820, height: 600), { AnyView(WorkbenchSettings(store: $0)) }, { $0.settingsPane = .agents }),
        ("settings-notifications", CGSize(width: 820, height: 600), { AnyView(WorkbenchSettings(store: $0)) }, { $0.settingsPane = .notifications }),
        ("thread-panes", CGSize(width: 1120, height: 760), { s in
            AnyView(PaneSplitCanvasView(store: s) {
                if let chat = DemoFixtures.directChatThreads.first {
                    AgentChatView(store: s, thread: chat)
                } else {
                    WorkHomeView(store: s)
                }
            })
        }, { s in
            if let chat = DemoFixtures.directChatThreads.first {
                s.selectChatThread(chat.id)
            }
            s.splitPaneRight()
            s.splitPaneDown()
        }),
        ("setup-task", CGSize(width: 1100, height: 820), { AnyView(TaskCockpitView(store: $0)) }, { _ in }),
        ("terminal-task", CGSize(width: 1440, height: 900), { AnyView(TaskCockpitView(store: $0)) }, { _ in }),
        ("terminal-engine", CGSize(width: 440, height: 100), { _ in
            AnyView(VStack { TerminalEngineSettings(engine: .constant(.preferred)) }.padding(20).frame(maxWidth: .infinity, maxHeight: .infinity).background(ToolrollPalette.paper))
        }, { _ in }),
        ("terminal-capacity", CGSize(width: 390, height: 844), { store in
            AnyView(StandaloneTerminalThreadView(store: store, terminalId: nil))
        }, { store in
            store.openNewTerminal(project: "Website")
        }),
        ("terminal-long", CGSize(width: 390, height: 844), { store in
            AnyView(StandaloneTerminalThreadView(store: store, terminalId: nil))
        }, { $0.openNewTerminal(project: "/work/Customer experience/Web platform/International storefront and documentation preview") }),
        ("terminal-empty", CGSize(width: 720, height: 480), { store in
            AnyView(StandaloneTerminalThreadView(store: store, terminalId: nil))
        }, { $0.openNewTerminal(project: "Website") }),
        ("terminal-drawer", CGSize(width: 340, height: 560), { AnyView(InspectorView(store: $0)) },
         { $0.toggleInspector(tab: .terminal) }),
        ("terminal-output", CGSize(width: 660, height: 400), { _ in
            AnyView(AgentOutputView(records: [
                LiveAgentRecord(k: "step", kind: "command", target: "swift test --filter PaneLayoutTests"),
                LiveAgentRecord(k: "done", ok: true, out: ["5 tests passed"]),
                LiveAgentRecord(k: "step", kind: "command", target: "git diff --check"),
                LiveAgentRecord(k: "done", ok: false, out: ["Sources/Navigation.swift:37: trailing whitespace"])
            ], isRunning: true).padding().background(ToolrollPalette.paper))
        }, { _ in }),
        ("terminal-panes", CGSize(width: 1440, height: 900), { s in
            AnyView(PaneSplitCanvasView(store: s) {
                if let chat = DemoFixtures.directChatThreads.first {
                    AgentChatView(store: s, thread: chat)
                } else {
                    WorkHomeView(store: s)
                }
            })
        }, { s in
            if let chat = DemoFixtures.directChatThreads.first {
                s.selectChatThread(chat.id)
            }
            s.splitPane(axis: .horizontal, content: .terminal(program: "shell", project: nil))
            s.splitPane(axis: .vertical, content: .terminal(program: "shell", project: nil))
        }),
    ]
    if only == nil || only?.split(separator: ",").contains("settings-terminal-import") == true {
        let review = try terminalReviewFixture(over: TerminalSettings().validated(), source: """
        font-size = 14
        adjust-cell-height = 15%
        cursor-style = bar
        copy-on-select = clipboard
        macos-option-as-alt = left
        keybind = ctrl+d=close_surface
        command = /bin/zsh
        """)
        shots.append(("settings-terminal-import", CGSize(width: 460, height: 460), { _ in
            AnyView(TerminalImportSheet(review: review, cancel: {}, apply: {}))
        }, { _ in }))
    }
    for chat in DemoFixtures.turboChats {
        let rules = try #require(chat.guardrails)
        let name = "turbo-" + (rules.governed ? rules.state : "codex")
        shots.append((name, CGSize(width: 1280, height: 800), { store in
            AnyView(HStack(spacing: 0) {
                InboxSidebarView(store: store).frame(width: 260)
                AgentChatView(store: store, thread: chat)
            })
        }, { $0.selectChatThread(chat.id) }))
        shots.append((name + "-details", CGSize(width: 300, height: 420), { store in
            AnyView(TurboPopover(store: store, threadID: chat.id, rules: rules).background(ToolrollPalette.paper))
        }, { _ in }))
    }
    let pending = try #require(DemoFixtures.turboChats.first)
    let push = try #require(pending.pendingStep)
    let rules = try #require(pending.guardrails)
    let turbo = try JSONDecoder().decode(TurboSettings.self, from: Data(#"""
        {"enabled":true,"version":1,"canChange":true,
         "scopes":[{"id":"read","label":"Read files","enabled":true},{"id":"edit","label":"Edit files","enabled":true},
                   {"id":"checks","label":"Run tests and builds","enabled":true},{"id":"git","label":"Local git","enabled":false}]}
        """#.utf8))
    let snapshot = ToolrollClient.ProjectSettingsSnapshot(repoPath: "/shop", projectName: "Shop",
        liveCommandsShown: false, liveViewNonce: nil, networkOpen: false, networkLocalAny: false,
        networkHosts: "", concurrency: 1, suggestedSetupCommand: "", turbo: turbo)
    shots.append(("turbo-settings", CGSize(width: 580, height: 570), { store in
        AnyView(WorkspaceForm {
            ProjectTurboSection(store: store, snapshot: snapshot, settings: turbo) { _, _ in }
        })
    }, { _ in }))
    shots.append(("turbo-popover", CGSize(width: 300, height: 340), { store in
        AnyView(TurboPopover(store: store, threadID: pending.id, rules: rules).background(ToolrollPalette.paper))
    }, { _ in }))
    shots.append(("turbo-card", CGSize(width: 760, height: 220), { store in
        AnyView(TurboStepCard(store: store, threadID: pending.id, step: push, count: 3)
            .frame(maxHeight: .infinity).background(ToolrollPalette.ground))
    }, { _ in }))
    let command = "git push origin " + String(repeating: "checkout-rounding-", count: 20)
    let long = TurboRequest(id: 1, digest: "long", title: "git push", reason: push.reason,
                            detail: #"{"tool":"Bash","input":{"command":"\#(command)"}}"#, hidden: false, askedAt: push.askedAt)
    let hidden = TurboRequest(id: 2, digest: "hidden", title: "Requested a tool", reason: "The input may contain a secret.",
                              detail: "The input may contain a secret.", hidden: true, askedAt: push.askedAt)
    for (name, requests) in [("long", [long, hidden, push]), ("hidden", [hidden]), ("minimum", [long, hidden, push])] {
        var sample = pending
        sample.guardrails = DirectChatGuardrails(state: "on", governed: true, line: "Turbo mode on", canPause: true,
                                               canResume: false, autoCount: 0, pending: requests)
        let chat = sample
        let size = name == "minimum" ? CGSize(width: 320, height: 580) : CGSize(width: 390, height: 844)
        shots.append(("turbo-" + name, size, { store in
            AnyView(AgentChatView(store: store, thread: chat).dynamicTypeSize(.xLarge))
        }, { store in store.chatThreads = [chat]; store.selectChatThread(chat.id) }))
    }
    for state in ["history", "empty", "failure"] {
        shots.append(("turbo-" + state, CGSize(width: 300, height: 380), { _ in
            AnyView(VStack(alignment: .leading, spacing: 16) {
                TurboActivity { _ in
                    if state == "failure" { throw ToolrollClientError.refused("Couldn’t load the steps.") }
                    if state == "empty" { return DirectChatStepsResponse() }
                    let latest = TurboStep(id: 3, summary: "git push", outcome: "allowed", by: "Alex", at: "2026-12-21T22:02:00Z")
                    return DirectChatStepsResponse(steps: [latest] + DemoFixtures.turboHistory, next: 1)
                }
            }.padding(16).frame(width: 300, alignment: .leading).background(ToolrollPalette.paper))
        }, { _ in }))
    }
    shots.append(("watch-helpers", CGSize(width: 620, height: 360), { store in
        let shelf = LiveSubagentGroup.build(from: store.liveRunSubRecords, isLive: true)
        return AnyView(HelperShelfView(shelf, selection: .constant(.list)).padding(16).liveShelfBounds())
    }, { $0.demoWatch = .working }))
    for state in SessionPreview.allCases where state != .selection {
        let name = "session-info-" + state.rawValue.lowercased().replacingOccurrences(of: " ", with: "-")
        shots.append((name, CGSize(width: 320, height: 960), {
            AnyView(SessionInfoPaneView(store: $0, preview: state).background(ToolrollPalette.paper))
        }, { $0.toggleInspector(tab: .session) }))
    }
    shots.append(("session-info-beside-chat", CGSize(width: 1440, height: 900), { store in
        AnyView(HStack(spacing: 0) {
            AgentChatView(store: store, thread: DemoFixtures.turboChats[0])
            InspectorView(store: store).frame(width: 360)
        })
    }, { $0.selectChatThread(DemoFixtures.turboChats[0].id); $0.toggleInspector(tab: .session) }))
    let release = NeedRow(id: "release:release-0-9-265", title: "Release Toolroll 0.9.265", href: "/t/release-0-9-265/release", project: "toolroll", age: "1d",
                          at: "2026-01-02T16:40:00.000Z", state: .needs, ask: .release, line: "Version 0.9.265 waits for your approval.",
                          action: .init(label: "Review release", href: "/t/release-0-9-265/release"))
    shots.append(("for-you-release", CGSize(width: 1180, height: 860), { store in
        AnyView(HStack(spacing: 0) {
            InboxSidebarView(store: store).frame(width: 260)
            WorkHomeView(store: store)
        })
    }, { store in
        guard let need = try? JSONSerialization.jsonObject(with: JSONEncoder().encode(release)),
              let group = try? JSONSerialization.data(withJSONObject: ["key": "asks", "label": "Needs you", "count": 1, "rows": [need]]),
              let asks = try? JSONDecoder().decode(WorkNeedGroup.self, from: group) else { return }
        store.workRowsResponse.needs = [asks]
        store.workRowsResponse.forYou = ForYou(count: store.needsRows.count + store.turboNeeds.count + 1, labels: .init(first: "Up first", other: "Other tasks"))
    }))
    for state in DemoFixtures.WatchState.allCases {
        shots.append(("watch-task-" + state.rawValue, CGSize(width: state == .working ? 620 : 1440, height: 900),
                      { AnyView(TaskCockpitView(store: $0)) }, { $0.demoWatch = state }))
        shots.append(("watch-fleet-" + state.rawValue, CGSize(width: 1100, height: 820),
                      { AnyView(LiveFleetView(store: $0)) }, { $0.demoWatch = state }))
    }
    if let reads = env["TOOLROLL_WINDOW_READS"].map({ URL(fileURLWithPath: $0) }) {
        func read<T: Decodable>(_ name: String, as type: T.Type) throws -> T {
            try JSONDecoder().decode(type, from: Data(contentsOf: reads.appendingPathComponent(name + ".json")))
        }
        for state in ["approve", "building", "result", "failed", "failed-open", "decision", "waiting-task", "lead"] {
            let rows = try read(state + "-work", as: WorkRowsResponse.self)
            let steps = try read(state + "-steps", as: StepCardsResponse.self)
            let chat = try read(state + "-chat", as: LeadChatResponse.self)
            shots.append(("for-you-" + state, CGSize(width: 1180, height: state.hasPrefix("failed") || state == "decision" ? 1240 : 860), { store in
                AnyView(HStack(spacing: 0) {
                    InboxSidebarView(store: store).frame(width: 260)
                    if state == "waiting-task" { TaskCockpitView(store: store) } else { WorkHomeView(store: store) }
                })
            }, { store in
                store.workRowsResponse = rows
                store.chatThreads = []
                if state == "failed-open", let group = rows.forYou?.groups.first {
                    store.forYouFolds.keep([group])
                    store.forYouFolds.toggle(group)
                    store.forYouFolds.showAll(group)
                }
                if state == "waiting-task" {
                    store.selectedTaskId = steps.task.id
                    store.stepCards = steps
                }
                store.leadChat = chat
                if state == "lead" { store.openLeadCanvas() }
            }))
        }
    }
    for state in ["draft", "replan", "chat", "refused", "expired", "replaced", "offline", "waiting", "approved", "unknown", "outside"] {
        shots.append(("proposal-" + state, CGSize(width: 440, height: 840),
                      { _ in AnyView(WorkflowProposalSample(state: state)) }, { _ in }))
    }
    shots.append(("setup-menu", CGSize(width: 300, height: 220), { _ in AnyView(SetupChoiceList { _ in }) }, { _ in }))
    shots.append(("lead-setup", CGSize(width: 1000, height: 900), { AnyView(WorkHomeView(store: $0).background(ToolrollPalette.ground)) }, { store in
        LeadWorkFixtures.open(store, [
            LeadMessage(id: 10, role: "operator", text: "Make lists work offline", at: "2026-12-19T11:24:00.000Z",
                        setup: SendSetup.both.setup),
            LeadMessage(id: 11, role: "assistant", text: "Here’s the workflow I’d use.", at: "2026-12-19T11:24:14.000Z",
                        cards: [LeadChatCard(id: DemoProposal.id, kind: "action", label: DemoProposal.title, workflow: true,
                                             workflowDraft: DemoProposal().summary)]),
        ])
        store.workDraftText = "And when can we ship?"
    }))
    for state in ["asking", "working", "ready", "accepted"] {
        shots.append(("taskchat-" + state, CGSize(width: 1440, height: 900), { store in
            AnyView(HStack(spacing: 0) {
                InboxSidebarView(store: store).frame(width: 296)
                TaskCockpitView(store: store)
                InspectorView(store: store).frame(width: 380)
            }.background(ToolrollPalette.ground))
        }, { store in
            store.demoWatch = state == "asking" ? .waiting : state == "working" ? .working : .done
            store.demoReview = state == "ready"
        }))
    }
    shots += leadMenuBarShots()
    try await renderReviewShots(shots, theme: theme, only: only, out: out)
}

typealias ReviewShot = (String, CGSize, @MainActor (WorkbenchStore) -> AnyView, @MainActor (WorkbenchStore) -> Void)

@MainActor
func renderReviewShots(_ shots: [ReviewShot], theme: Theme, only: String?, out: String?) async throws {
    let application = NSApplication.shared
    let priorAppearance = application.appearance
    defer { application.appearance = priorAppearance }
    let env = ProcessInfo.processInfo.environment
    let model = WorkspaceThemeEngine.shared.appearance
    let original = model.value
    defer { model.preview(original) }
    let selected = shots.filter { only == nil || only!.split(separator: ",").contains(Substring($0.0)) }
    let helperPages = selected.filter { $0.0.hasPrefix("task-page") }.map { name, size, view, prepare in
        (name + "-helpers", size, view, prepare)
    }
    for (name, size, view, prepare) in selected + helperPages {
        for (mode, appearance) in [("light", NSAppearance.Name.aqua), ("dark", .darkAqua)] {
            if let requested = env["TOOLROLL_WINDOW_MODE"], mode != requested { continue }
            model.preview(AppearancePreference(theme: theme.rawValue, scheme: mode))
            let store = WorkbenchStore(demoMode: true)
            store.isSetupOpen = false
            #if DEBUG
            store.crewSample = name.hasPrefix("crew") ? name : nil
            #endif
            prepare(store)
            if name == "crew-answers-task" || name == "crew-answers-chat" {
                await store.selectTask("t-handoff-rebase")
                if name == "crew-answers-task" { store.taskChat = TaskChatSession() }
                try #require(store.taskChat.loaded == (name == "crew-answers-chat"))
                try #require(store.stepCards?.leadAnswers?.isEmpty == false)
            }
            if name.hasPrefix("taskchat-") {
                await store.selectTask("t-handoff-rebase")
                store.showTaskDrawer("t-handoff-rebase")
                try #require(store.taskChat.loaded && !store.taskChat.chat.rows().isEmpty)
                #expect((store.stepCards?.question != nil) == (name == "taskchat-asking"))
                #expect((store.stepCards?.review != nil) == (name == "taskchat-ready"))
                #expect((store.chatMessageRun != nil) == (store.demoWatch != .done))
            }
            if name.hasPrefix("watch-") {
                await store.selectTask("t-handoff-rebase")
                await store.refreshLiveFleet()
                let tile = try #require(store.liveFleetTiles.first)
                let overview = try #require(store.taskOverview)
                #expect(tile.activityText == overview.now?.text)
                #expect(tile.current?.plan == overview.checklist)
                #expect(tile.activityText?.contains("ago") == true)
                #expect((tile.statusLabel == nil) == tile.isWorking)
                #expect(tile.isNeedsYou == name.contains("waiting"))
            }
            if name.hasPrefix("task-page") {
                await store.selectTask(name.hasSuffix("-helpers") ? "t-handoff-rebase" : "t-auth-refresh")
                store.taskChat = TaskChatSession()
                store.setTaskViewMode(.activity)
            }
            if name == "setup-task" {
                await store.selectTask("t-handoff-rebase")
                let steps = try #require(store.stepCards)
                var body = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(steps)) as? [String: Any])
                body["setup"] = ["planning": "dynamic", "communication": "crew", "by": "Alex", "you": true]
                store.stepCards = try JSONDecoder().decode(StepCardsResponse.self, from: JSONSerialization.data(withJSONObject: body))
            }
            if name == "terminal-task" {
                await store.selectTask("t-handoff-rebase")
                store.setTaskViewMode(.split)
            }
            if name == "terminal-capacity" {
                for number in 0..<store.terminalStore.maxLiveTerminals {
                    _ = try store.terminalStore.attachDemo(terminalId: "demo-term-\(number)", project: "Website",
                                                           program: "shell", branch: "main", makeActive: false)
                }
                store.detachHiddenTerminals()
            }
            if name == "terminal-panes" {
                for pane in store.paneWorkspace.allLeaves where pane.content != .activeWork {
                    await store.startPaneTerminal(paneId: pane.id)
                }
            }
            let window = PreviewWindow(contentRect: NSRect(origin: .zero, size: size),
                                  styleMask: [.borderless],
                                  backing: .buffered, defer: false)
            window.appearance = NSAppearance(named: appearance)
            application.appearance = window.appearance
            let stillFan = name.hasPrefix("crew-fan-")
            let content = view(store).workspaceTheme().frame(width: size.width, height: size.height)
                .transaction { transaction in
                    if stillFan {
                        transaction.disablesAnimations = true
                        transaction.animation = nil
                    }
                }
            let host = NSHostingView(rootView: content)
            host.sizingOptions = []
            let container = NSView(frame: NSRect(origin: .zero, size: size))
            window.contentView = container
            container.addSubview(host)
            host.autoresizingMask = []
            host.frame = NSRect(origin: .zero, size: size)
            window.alphaValue = 0
            window.ignoresMouseEvents = true
            window.level = NSWindow.Level(rawValue: NSWindow.Level.normal.rawValue - 1)
            window.setFrameOrigin(NSScreen.main?.visibleFrame.origin ?? .zero)
            window.orderBack(nil)
            window.setFrame(NSRect(origin: .zero, size: size), display: true)
            container.setFrameSize(size)
            host.layoutSubtreeIfNeeded()
            host.displayIfNeeded()
            await Task.yield()
            window.layoutIfNeeded()
            window.displayIfNeeded()
            await Task.yield()
            let frame = host
            try #require(host.visibleRect.size == size)
            try #require(frame.bounds.size == size)
            CATransaction.flush()
            frame.wantsLayer = true
            frame.layoutSubtreeIfNeeded()
            frame.displayIfNeeded()
            if name.hasPrefix("task-page") {
                let summary = name.hasSuffix("-helpers") ? "helpers.summary" : "shelf.summary"
                try await checkPageEdges(["task.bar", "task.content", summary, "task.composer"], in: host)
            }
            var closedCrew: CrewRowPicture?
            let crew = name.hasPrefix("crew")
            let checksHeader = crew && (name.hasSuffix("-900") || name.hasSuffix("-wide"))
            if crew { AccessibilityReaders.start() }
            defer { if crew { AccessibilityReaders.stop() } }
            if crew {
                try await crewWait(name.hasPrefix("crew-answers") ? "lead.answer.164" : "crew.options", in: host)
                if checksHeader {
                    try await checkPageEdges(["crew.viewport"], in: host)
                    try await crewWait("lead.model", in: host, reading: "GPT-6.3 Astra")
                    try #require(ProviderBrandGlyph.image(for: "codex") != nil)
                    if stillFan {
                        closedCrew = try CrewRowPicture(host)
                        try await showCrew(in: host)
                        try await checkPageEdges(["crew.viewport"], in: host)
                    }
                }
                frame.layoutSubtreeIfNeeded()
                frame.displayIfNeeded()
            }
            if name == "turbo-long" || name == "turbo-minimum" {
                func descendants(_ view: NSView) -> [NSView] {
                    view.subviews.flatMap { [$0] + descendants($0) }
                }
                let views = descendants(host)
                let composer = try #require(views.compactMap { $0 as? NSTextField }.first { $0.isEditable })
                let field = composer.convert(composer.bounds, to: host)
                #expect(host.bounds.contains(field))
                let command = try #require(views.compactMap { $0 as? NSScrollView }.first {
                    $0.bounds.width < size.width && ($0.documentView?.bounds.height ?? 0) > $0.bounds.height
                })
                let block = command.convert(command.bounds, to: host)
                #expect(host.bounds.contains(block))
                #expect(block.height > 0 && block.height <= 120)
                #expect(block.maxY < field.minY)
            }
            func capture() throws -> NSBitmapImageRep {
                if crew {
                    window.layoutIfNeeded()
                    window.display()
                    CATransaction.flush()
                }
                let rep = try windowBitmap(frame, sessions: Array(store.terminalStore.sessions.values))
                if #available(macOS 26, *) {
                    try captureGlassContent(in: frame, bitmap: rep)
                }
                return rep
            }
            let rep: NSBitmapImageRep
            if let closedCrew {
                rep = try await closedCrew.checkOpened(in: host, capture: capture)
            } else { rep = try capture() }
            if checksHeader { try CrewRowPicture.checkModel(in: host, bitmap: rep) }
            let png = try #require(rep.representation(using: .png, properties: [:]))
            if name.hasPrefix("menubar-") { #expect(png.count > 8_000) }
            if let out { try png.write(to: URL(fileURLWithPath: out).appendingPathComponent("\(name)-\(mode).png")) }
            if name == "taskchat-ready" {
                try checkReviewActions(in: host, picture: rep)
            }
            if name.hasPrefix("taskchat-") {
                try checkAgentText(in: host)
            }
            window.orderOut(nil)
        }
    }
}

@MainActor
private func checkAgentText(in host: NSView) throws {
    AccessibilityReaders.start()
    defer { AccessibilityReaders.stop() }
    func left(_ match: (AnyObject) -> Bool, _ what: String) throws -> CGFloat {
        let found = crewFind(match, in: host)
        let node = try #require(found, "Missing \(what)")
        let frame: CGRect? = node.accessibilityFrame?()
        return try #require(frame).minX
    }
    func says(_ words: String, _ node: AnyObject) -> Bool {
        let label: String? = node.accessibilityLabel?()
        let value: Any? = (node as? NSAccessibilityProtocol)?.accessibilityValue()
        return (label ?? "").contains(words) || ((value as? String) ?? "").contains(words)
    }
    let step = try left({ $0.accessibilityRole?() == .button && says("handoff-cli.ts", $0) }, "the first step")
    let text = try left({ $0.accessibilityRole?() == .staticText && says("I found one setting", $0) }, "the agent's text")
    #expect(abs(text - step) < 1, "The agent's text starts \(text - step) points away from its steps")
}

@MainActor
private func checkReviewActions(in host: NSView, picture: NSBitmapImageRep) throws {
    AccessibilityReaders.start()
    defer { AccessibilityReaders.stop() }
    let window = try #require(host.window)
    let scale = CGFloat(picture.pixelsWide) / host.bounds.width
    var heights: [CGFloat] = []
    func fill(_ title: String) throws -> NSColor {
        let button = crewFind({ node in
            node.accessibilityRole?() == .button &&
                (node.accessibilityTitle?() == title || node.accessibilityLabel?() == title)
        }, in: host)
        let control = try #require(button, "Missing \(title)")
        #expect(control.isAccessibilityEnabled?() == true, "\(title) is disabled")
        let frame = try #require(control.accessibilityFrame?())
        let box = host.convert(window.convertFromScreen(frame), from: nil)
        heights.append(box.height)
        try #require(host.bounds.contains(box) && !box.isEmpty)
        let y = host.isFlipped ? box.midY : host.bounds.height - box.midY
        return try #require(picture.colorAt(x: Int((box.minX + DesignTokens.spaceXs) * scale), y: Int(y * scale)))
    }
    let primary = try fill("Accept")
    for title in ["Request changes", "View diff"] {
        let secondary = try fill(title)
        #expect(primary != secondary, "Accept has the same fill as \(title)")
    }
    #expect(Set(heights).count == 1)
}

@available(macOS 26, *)
@MainActor
private func captureGlassContent(in root: NSView, bitmap: NSBitmapImageRep) throws {
    let context = try #require(NSGraphicsContext(bitmapImageRep: bitmap)).cgContext
    let scale = CGFloat(bitmap.pixelsWide) / root.bounds.width
    context.scaleBy(x: scale, y: scale)
    func capture(_ view: NSView) throws {
        guard !view.isHidden, !view.visibleRect.isEmpty else { return }
        if let glass = view as? NSGlassEffectView, let content = glass.contentView {
            content.appearance = root.effectiveAppearance
            content.layoutSubtreeIfNeeded()
            content.displayIfNeeded()
            let rep = try #require(content.bitmapImageRepForCachingDisplay(in: content.bounds))
            content.effectiveAppearance.performAsCurrentDrawingAppearance {
                content.cacheDisplay(in: content.bounds, to: rep)
            }
            var box = content.convert(content.bounds, to: root)
            if root.isFlipped { box.origin.y = root.bounds.height - box.maxY }
            context.saveGState()
            context.addPath(CGPath(roundedRect: box, cornerWidth: glass.cornerRadius, cornerHeight: glass.cornerRadius, transform: nil))
            context.clip()
            context.draw(try #require(rep.cgImage), in: box)
            context.restoreGState()
        } else {
            for subview in view.subviews { try capture(subview) }
        }
    }
    try capture(root)
}
