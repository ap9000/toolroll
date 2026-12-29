import AppKit
import SwiftUI
import ToolrollCore
import struct ToolrollShared.SessionInfo
import struct ToolrollShared.SessionInfoModel
import ToolrollSharedUI

private typealias Fact = SessionInfoModel.Fact

struct SessionInfoPaneView: View {
    let store: WorkbenchStore
    @State private var visible = false
    @State var preview = SessionPreview.selection
    @State private var sampleTime = Date.now
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var reader: SessionInfoController { store.sessionInfo }
    private var demo: Bool { store.activeProfile.isDemo }
    private var target: SessionInfoTarget? { demo ? preview.target(store.activeSessionInfoTarget) : store.activeSessionInfoTarget }
    private var request: SessionInfoTarget? {
        guard !demo, visible, store.isInspectorVisible, store.inspectorTab == .session,
              store.offersSessionInfo, store.client != nil else { return nil }
        return target
    }
    private var motionOff: Bool { reduceMotion || WorkspaceThemeEngine.shared.config.reducedMotion }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Text(verbatim: target?.title ?? "Session")
                    .font(DesignTokens.typeHeadline).monospacedDigit()
                    .accessibilityAddTraits(.isHeader)
                Spacer(minLength: 4)
                if demo {
                    Picker("Preview", selection: $preview) {
                        ForEach(SessionPreview.allCases, id: \.self) { Text($0.rawValue).tag($0) }
                    }
                    .labelsHidden().pickerStyle(.menu).fixedSize()
                    .buttonStyle(.borderless)
                    .onChange(of: preview) { sampleTime = .now }
                }
                Button("Close inspector", systemImage: "xmark") { store.isInspectorVisible = false }
                    .labelStyle(.iconOnly)
                    .buttonStyle(ToolrollIconButtonStyle(size: 28))
                    .help("Close inspector (⌘I)")
            }
            .padding(.leading, 20).padding(.trailing, 12).padding(.vertical, 8)

            ScrollView {
                content
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 8).padding(.bottom, 20)
            }
            .id(target)
            .modifier(SessionScroll(reader: reader))
        }
        .font(DesignTokens.typeCallout)
        .foregroundStyle(ToolrollPalette.ink)
        .background(WindowVisibility(visible: $visible))
        .onChange(of: request, initial: true) {
            guard let request, let client = store.client else { reader.close(); return }
            reader.open(request) { try await client.fetchSessionInfo(for: request) }
        }
        .onChange(of: store.activeSessionInfoTarget) {
            guard demo else { return }
            preview = .selection
            sampleTime = .now
        }
        .onDisappear { reader.close() }
    }

    @ViewBuilder private var content: some View {
        if demo ? preview == .older : store.supportsSessionInfo == false {
            message("Update Toolroll on the connected computer.")
        } else if let target {
            if demo {
                switch preview {
                case .loading: loading
                case .error: failure(.invalid)
                default:
                    let sample = preview.sample(target, chats: store.chatThreads, at: sampleTime)
                    details(sample, at: sampleTime, offline: preview == .offline)
                }
            } else if store.client == nil {
                message("Reconnect to Toolroll in Settings.", icon: "wifi.slash")
            } else if reader.target == target, let reading = reader.reading {
                details(reading.info, at: reading.received, offline: reader.problem == .offline || !store.sseConnected)
            } else if reader.target == target, let problem = reader.problem {
                failure(problem)
            } else {
                loading
            }
        } else {
            message("Open a run or direct chat to see its details.")
        }
    }

    private func details(_ info: SessionInfo, at date: Date, offline: Bool) -> some View {
        let model = store.sessionDetails(info)
        let ticking = info.live && info.finishedAt == nil && !offline && visible
        return VStack(alignment: .leading, spacing: 16) {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) {
                    if offline {
                        Label(demo || reader.problem == .offline ? "Offline" : "Updates paused", systemImage: "wifi.slash")
                        Spacer(minLength: 4)
                        retry
                    } else {
                        StatusGlyph(model.status.tone, animate: ticking && !motionOff)
                        Text(verbatim: model.status.word)
                    }
                }
                .font(DesignTokens.typeTitle2)
                .frame(minHeight: 28)
                if offline {
                    Text("Last read \(date.formatted(date: .abbreviated, time: .shortened))")
                        .foregroundStyle(ToolrollPalette.muted)
                } else if let step = model.step {
                    Text(verbatim: step).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                }
                VStack(spacing: 0) {
                    ForEach(model.facts.filter { $0.group == .timing }) { fact in
                        if ticking, fact.kind == .elapsed, let ms = info.elapsedMs {
                            elapsed(fact.label, milliseconds: ms, since: date)
                        } else {
                            SessionFact(fact: fact)
                        }
                    }
                }
            }
            .padding(.horizontal, 12)
            section("Agent", .agent, model)
            section("Usage", .usage, model)
            section("Access", .access, model)
            section("Workspace", .place, model)
        }
    }

    private func elapsed(_ label: String, milliseconds: Int, since date: Date) -> some View {
        TimelineView(.periodic(from: date, by: 1)) { tick in
            let seconds = Double(milliseconds) / 1000 + max(0, tick.date.timeIntervalSince(date))
            let duration = Duration.seconds(Int(seconds))
            let time = duration.formatted(.time(pattern: .hourMinuteSecond(padHourToLength: 2)))
            SessionFact(fact: Fact(.timing, label, time, .elapsed))
                .accessibilityLabel(Text(verbatim: label))
                .accessibilityValue(Text(duration.formatted(.units(allowed: [.hours, .minutes, .seconds], width: .wide))))
                .contentTransition(.identity)
        }
    }

    @ViewBuilder private func section(_ name: String, _ group: SessionInfoModel.Group, _ model: SessionDetails) -> some View {
        let rows = model.facts.filter { $0.group == group }
        if !rows.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
                Text(verbatim: name).font(DesignTokens.typeHeadline)
                    .accessibilityAddTraits(.isHeader).padding(.leading, 12)
                VStack(spacing: 0) {
                    ForEach(rows) { fact in SessionFact(fact: fact) }
                }
                .padding(.horizontal, 12).padding(.vertical, 4)
                .background(ToolrollPalette.ground, in: RoundedRectangle(cornerRadius: DesignTokens.radiusGroup))
            }
        }
    }

    private var loading: some View {
        details(SessionInfo(live: false, provider: "Agent", model: "Model name", effort: "High",
                            startedAt: "2026-01-01T10:00:00Z", elapsedMs: 0, tokensIn: 1000, tokensOut: 100,
                            project: "Project", access: "Computer access"), at: sampleTime, offline: false)
            .redacted(reason: .placeholder).disabled(true).allowsHitTesting(false)
            .accessibilityElement(children: .ignore).accessibilityLabel("Loading session details")
    }

    private func message(_ text: String, icon: String = "info.circle", canRetry: Bool = false) -> some View {
        ContentUnavailableView { Label(text, systemImage: icon) } actions: { if canRetry { retry } }
    }

    @ViewBuilder private func failure(_ problem: SessionInfoController.Problem) -> some View {
        switch problem {
        case .offline: message("Offline", icon: "wifi.slash", canRetry: true)
        case .signedOut: message("Sign in again in Settings.")
        case .missing: message("This session is no longer available.", canRetry: true)
        case .invalid: message("Couldn’t read session details.", canRetry: true)
        }
    }

    private var retry: some View {
        Button(!demo && reader.problem == nil ? "Refresh" : "Retry") {
            if demo { preview = .run } else { reader.refresh() }
        }
        .buttonStyle(KitButtonStyle(.ghost, compact: true))
        .disabled(reader.refreshing).fixedSize()
    }
}

private extension SessionInfoModel.Fact {
    var hasCopyButton: Bool {
        switch kind {
        case .process, .code: true
        default: false
        }
    }
}

private struct SessionFact: View {
    let fact: Fact
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var copied: String?
    private var copyLabel: String {
        if case .process(let pid) = fact.kind { return "Copy process ID \(pid)" }
        return "Copy \(fact.label.lowercased())"
    }

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 4) {
                label
                Spacer(minLength: 4)
                copyButton
                value
            }
            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: 4) {
                    label
                    Spacer(minLength: 0)
                    copyButton
                }
                .frame(minHeight: 28)
                value.padding(.bottom, 8)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, minHeight: 28, alignment: .leading)
        .contentShape(Rectangle())
        .contextMenu {
            if let text = fact.copyValue {
                Button(copyLabel) { copy(text) }
                if case .process = fact.kind { Button("Copy details") { copy(fact.value) } }
            }
        }
    }

    private var label: some View {
        Text(verbatim: fact.label).foregroundStyle(ToolrollPalette.muted).accessibilityHidden(true)
    }

    @ViewBuilder private var copyButton: some View {
        if fact.hasCopyButton, let text = fact.copyValue {
            Button { copy(text) } label: {
                Image(systemName: copied == text ? "checkmark" : "doc.on.doc")
                    .contentTransition(.opacity)
            }
            .buttonStyle(ToolrollIconButtonStyle(size: 28))
            .foregroundStyle(ToolrollPalette.muted)
            .accessibilityLabel(copyLabel).help(copied == text ? "Copied" : copyLabel)
            .task(id: copied) {
                guard copied != nil else { return }
                do { try await Task.sleep(for: .seconds(1)) } catch { return }
                copied = nil
            }
            .animation(reduceMotion || WorkspaceThemeEngine.shared.config.reducedMotion ? nil :
                        .easeOut(duration: DesignTokens.motionFast), value: copied)
        }
    }

    private var value: some View {
        HStack(spacing: 4) {
            if fact.kind == .provider {
                ProviderBrandGlyph(provider: fact.value, size: 16).accessibilityHidden(true)
            }
            Text(verbatim: fact.value)
                .font(fact.hasCopyButton ? DesignTokens.typeMono : DesignTokens.typeCallout)
                .monospacedDigit().textSelection(.enabled)
                .foregroundStyle(fact.kind == .missing ? ToolrollPalette.muted : ToolrollPalette.ink)
                .accessibilityLabel(Text(verbatim: "\(fact.label), \(fact.value)"))
        }
    }

    private func copy(_ text: String) {
        let board = NSPasteboard.general
        board.clearContents()
        if board.setString(text, forType: .string) {
            copied = text
            AccessibilityNotification.Announcement("Copied").post()
        } else {
            AccessibilityNotification.Announcement("Couldn’t copy").post()
        }
    }
}

private struct SessionScroll: ViewModifier {
    let reader: SessionInfoController
    func body(content: Content) -> some View {
        if #available(macOS 15, *) {
            content.onScrollPhaseChange { _, phase in _ = reader.setScrolling(phase.isScrolling) }
        } else {
            content
        }
    }
}
