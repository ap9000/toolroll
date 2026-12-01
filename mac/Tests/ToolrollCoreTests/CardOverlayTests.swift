import Foundation
import Testing
@testable import ToolrollCore

@Suite("CardOverlay & LiveLeadTurn")
struct CardOverlayTests {
    @Test("Default overlay shortcut is Control+Shift+O and valid")
    func defaultShortcutValid() {
        let shortcut = CardOverlayShortcut.defaultShortcut
        #expect(shortcut.displayLabel == "⌃⇧O")
        #expect(shortcut.validate() == nil)
    }

    @Test("Overlay shortcut rejects missing modifiers, forbidden keys, and reserved system shortcuts")
    func shortcutValidationRules() {
        let shiftOnly = CardOverlayShortcut(keyCode: 31, carbonModifiers: CardOverlayShortcut.shiftMask, keyLabel: "O")
        #expect(shiftOnly.validate() == .missingModifier)

        let cmdEscape = CardOverlayShortcut(keyCode: 53, carbonModifiers: CardOverlayShortcut.commandMask, keyLabel: "ESC")
        #expect(cmdEscape.validate() == .forbiddenKey)

        let cmdCopy = CardOverlayShortcut(keyCode: 8, carbonModifiers: CardOverlayShortcut.commandMask, keyLabel: "C")
        #expect(cmdCopy.validate() == .reservedSystemShortcut)

        let cmdShiftScreenshot = CardOverlayShortcut(
            keyCode: 21,
            carbonModifiers: CardOverlayShortcut.commandMask | CardOverlayShortcut.shiftMask,
            keyLabel: "4"
        )
        #expect(cmdShiftScreenshot.validate() == .reservedSystemShortcut)

        let optionK = CardOverlayShortcut(keyCode: 40, carbonModifiers: CardOverlayShortcut.optionMask, keyLabel: "K")
        #expect(optionK.displayLabel == "⌥K")
        #expect(optionK.validate() == nil)
    }

    @Test("Overlay settings round-trip cleanly on disk")
    func settingsRoundTrip() {
        let tmp = FileManager.default.temporaryDirectory
            .appendingPathComponent("toolroll-overlay-test-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tmp) }
        let file = tmp.appendingPathComponent("card-overlay.json")

        let custom = CardOverlaySettings(
            enabled: true,
            shortcut: CardOverlayShortcut(keyCode: 40, carbonModifiers: CardOverlayShortcut.optionMask, keyLabel: "K")
        )
        CardOverlaySettingsStore.save(custom, to: file)
        let loaded = CardOverlaySettingsStore.load(from: file)
        #expect(loaded == custom)
    }

    @Test("Target picker prioritizes newest notified waiting task, then agent requests, then other waiting tasks")
    func targetPickerOrder() {
        let rowA = WorkRow(id: "t-1", title: "First waiting", project: "toolroll", status: .needs, word: "Needs approval")
        let rowB = WorkRow(id: "t-2", title: "Just notified", project: "toolroll", status: .needs, word: "Question")
        let rowDone = WorkRow(id: "t-3", title: "Finished", project: "toolroll", status: .finished, word: "Done")
        let req = AgentRequest(
            id: "r-1",
            kind: .network,
            repo: "/tmp/repo",
            projectName: "toolroll",
            requester: "builder",
            summary: "Allow api.github.com",
            why: "Fetch PR metadata",
            params: AgentRequestParams()
        )

        let stack = CardOverlayTargetPicker.buildStack(
            agentRequests: [req],
            rows: [rowA, rowB, rowDone],
            lastNotifiedTaskId: "t-2"
        )
        #expect(stack.map(\.id) == ["task:t-2", "req:r-1", "task:t-1"])
        #expect(CardOverlayTargetPicker.resolvedIndex(currentId: "req:r-1", in: stack) == 1)
        #expect(CardOverlayTargetPicker.resolvedIndex(currentId: "missing", in: stack) == 0)
    }

    @Test("Target picker moves deferred cards to the back and respects project filters")
    func targetPickerDeferAndFilter() {
        let rowA = WorkRow(id: "t-1", title: "Alpha question", project: "alpha", status: .needs, word: "Question")
        let rowB = WorkRow(id: "t-2", title: "Beta approval", project: "beta", status: .needs, word: "Needs approval")
        let rowC = WorkRow(id: "t-3", title: "Alpha approval", project: "alpha", status: .needs, word: "Needs approval")

        let deferred = CardOverlayTargetPicker.buildStack(
            agentRequests: [],
            rows: [rowA, rowB, rowC],
            lastNotifiedTaskId: nil,
            deferredIds: ["task:t-1", "task:t-2"]
        )
        #expect(deferred.map(\.id) == ["task:t-3", "task:t-1", "task:t-2"])

        let filtered = CardOverlayTargetPicker.buildStack(
            agentRequests: [],
            rows: [rowA, rowB, rowC],
            lastNotifiedTaskId: nil,
            projectFilter: "alpha"
        )
        #expect(filtered.map(\.id) == ["task:t-1", "task:t-3"])
    }

    @Test("Context composer attaches card project and prefix unless overridden or dismissed")
    func contextComposerRules() {
        let row = WorkRow(id: "t-9", title: "Ship overlay", project: "toolroll", status: .needs, word: "Question")
        let taskCard = CardOverlayItem(id: "task:t-9", kind: .waitingTask(row))
        let req = AgentRequest(
            id: "r-9",
            kind: .network,
            repo: "/tmp/repo",
            projectName: "alpha",
            requester: "builder",
            summary: "Allow registry.npmjs.org",
            why: "Install packages",
            params: AgentRequestParams()
        )
        let reqCard = CardOverlayItem(id: "req:r-9", kind: .agentRequest(req))

        #expect(CardOverlayContextComposer.targetProject(explicitProject: nil, activeCard: taskCard, attachCardContext: true) == "toolroll")
        #expect(CardOverlayContextComposer.targetProject(explicitProject: "other", activeCard: taskCard, attachCardContext: true) == "other")
        #expect(CardOverlayContextComposer.targetProject(explicitProject: nil, activeCard: taskCard, attachCardContext: false) == nil)

        #expect(
            CardOverlayContextComposer.messageBody(text: "Looks good", activeCard: taskCard, attachCardContext: true)
                == "[Regarding t-9: Ship overlay]\nLooks good"
        )
        #expect(
            CardOverlayContextComposer.messageBody(text: "Please close t-9", activeCard: taskCard, attachCardContext: true)
                == "Please close t-9"
        )
        #expect(
            CardOverlayContextComposer.messageBody(text: "Looks good", activeCard: taskCard, attachCardContext: false)
                == "Looks good"
        )
        #expect(
            CardOverlayContextComposer.messageBody(text: "Allow it", activeCard: reqCard, attachCardContext: true)
                == "[Regarding request: Allow registry.npmjs.org]\nAllow it"
        )
    }

    @Test("Overlay geometry hugs trailing edge of visible display frame")
    func panelGeometryTrailingEdge() {
        let screen = CardOverlayRect(x: 0, y: 25, width: 1728, height: 1092)
        let frame = CardOverlayGeometry.panelFrame(visibleFrame: screen)
        #expect(frame.width == 560)
        #expect(frame.x == 1728 - 560 - 20)
        #expect(frame.y == 25 + 24)
        #expect(frame.height == 1092 - 48)
    }

    @Test("SSEParser decodes live Lead turn payloads with tool states while preserving bare turn events")
    func sseLiveLeadTurnParsing() {
        let bare = SSEParser.parseFrame(event: "turn", data: #"{"room":"task:t-1"}"#)
        #expect(bare == .turn(room: "task:t-1"))

        let payload = """
        {"room":"chat","turn":42,"status":"Writing…","text":"Looking at that now.","done":false,"ok":false,"steps":[{"tools":["Checking tasks"],"toolCalls":[{"id":"c1","label":"Checking tasks","state":"succeeded"}]}]}
        """
        let parsed = SSEParser.parseFrame(event: "turn", data: payload)
        #expect(parsed == .leadTurn(
            room: "chat",
            turn: LiveLeadTurn(
                room: "chat",
                turnId: 42,
                status: "Writing…",
                text: "Looking at that now.",
                tools: [LiveLeadToolCall(id: "c1", label: "Checking tasks", state: "succeeded")],
                done: false,
                ok: false
            )
        ))
    }
}
