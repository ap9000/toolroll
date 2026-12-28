import SwiftUI
import ToolrollShared

/// A skill step a person answers: its questions or options, with the brief beside them on Mac and behind a button on
/// iPhone. Every act goes to `onPerformAction`, and the screen shows the step that answers.
public struct SkillThreadWorkspaceView: View {
    public let threadTitle: String
    public let workflowSubtitle: String
    /// What the step before this one said, under its own title.
    public let upstreamLabel: String?
    public let upstreamSummary: String?
    @State private var session: SkillStepSession
    @State private var showInspector: Bool
    @State private var actionBusy = false
    @State private var actionError: String?
    @State private var movedOn = false
    public let onPerformAction: @MainActor (SkillStepAction) async throws -> SkillStepActionResponse
    /// The step as it is now, or nil once the card has moved on. Read after an act that wasn't confirmed.
    public let onRead: @MainActor () async throws -> SkillStepSession?
    public var onClose: (() -> Void)?

    @Environment(\.toolrollThemeColors) private var colors

    public init(
        threadTitle: String,
        workflowSubtitle: String,
        upstreamLabel: String? = nil,
        upstreamSummary: String? = nil,
        session: SkillStepSession,
        showInspector: Bool = true,
        onPerformAction: @escaping @MainActor (SkillStepAction) async throws -> SkillStepActionResponse,
        onRead: @escaping @MainActor () async throws -> SkillStepSession?,
        onClose: (() -> Void)? = nil
    ) {
        self.threadTitle = threadTitle
        self.workflowSubtitle = workflowSubtitle
        self.upstreamLabel = upstreamLabel
        self.upstreamSummary = upstreamSummary
        _session = State(initialValue: session)
        _showInspector = State(initialValue: showInspector)
        self.onPerformAction = onPerformAction
        self.onRead = onRead
        self.onClose = onClose
    }

    public var body: some View {
        #if os(macOS)
        macLayout
        #else
        phoneLayout
        #endif
    }

    #if os(macOS)
    private var macLayout: some View {
        HSplitView {
            VStack(spacing: 0) {
                HStack(spacing: DesignTokens.spaceSm) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(verbatim: threadTitle)
                            .font(DesignTokens.typeTitle2)
                            .foregroundStyle(DesignTokens.textPrimary)
                        Text(verbatim: workflowSubtitle)
                            .font(DesignTokens.typeFootnote)
                            .foregroundStyle(DesignTokens.textSecondary)
                    }
                    Spacer(minLength: 0)
                    if session.liveSpec != nil {
                        Button {
                            showInspector.toggle()
                        } label: {
                            Label(showInspector ? "Hide Inspector" : "Show Inspector", systemImage: "sidebar.right")
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .keyboardShortcut("i", modifiers: .command)
                    }
                    if let onClose, session.status != .handedOff {
                        Button("Close", action: onClose)
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                            .keyboardShortcut(.cancelAction)
                    }
                }
                .padding(.horizontal, DesignTokens.spaceXl)
                .padding(.vertical, DesignTokens.spaceMd)
                .background(colors.surfaceWindow)

                Divider()

                ScrollView {
                    threadMessages(specPresentation: .externalInspector, allowInlineToggle: false)
                        .padding(DesignTokens.spaceXl)
                        .frame(maxWidth: 760, alignment: .leading)
                        .frame(maxWidth: .infinity, alignment: .center)
                }
                .background(colors.surfaceWindow)
            }
            .frame(minWidth: 520, maxWidth: .infinity, maxHeight: .infinity)

            if showInspector, let spec = session.liveSpec {
                ScrollView {
                    LiveSpecPreviewView(
                        spec: spec,
                        mode: .inspector,
                        canApprove: session.canApproveBrief && !movedOn,
                        onApprove: { handle(.approveSpec(expectedRevision: session.revision)) }
                    )
                }
                .background(colors.surfaceContent)
                .frame(minWidth: 320, idealWidth: 380, maxWidth: 440, maxHeight: .infinity)
            }
        }
        .background(colors.surfaceWindow)
    }
    #endif

    #if os(iOS)
    private var phoneLayout: some View {
        NavigationStack {
            ScrollView {
                threadMessages(specPresentation: .compactPill)
                    .padding(.horizontal, DesignTokens.phoneGutter)
                    .padding(.vertical, DesignTokens.phoneBlock)
            }
            .background(colors.surfaceWindow)
            .navigationTitle(threadTitle)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if let onClose {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Done", action: onClose)
                    }
                }
            }
        }
    }
    #endif

    private func threadMessages(specPresentation: SkillThreadStepView.SpecPresentation, allowInlineToggle: Bool = true) -> some View {
        VStack(alignment: .leading, spacing: DesignTokens.spaceLg) {
            if let upstreamLabel, let upstreamSummary, !upstreamLabel.isEmpty, !upstreamSummary.isEmpty {
                DisclosureGroup {
                    Text(verbatim: upstreamSummary)
                        .font(DesignTokens.typeCallout)
                        .foregroundStyle(DesignTokens.textPrimary)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.top, DesignTokens.spaceSm)
                } label: {
                    Text(verbatim: upstreamLabel)
                        .font(DesignTokens.typeHeadline)
                        .foregroundStyle(DesignTokens.textPrimary)
                }
                .padding(DesignTokens.spaceMd)
                .background(colors.stepBlock, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous))
                .accessibilityIdentifier("skill.upstream")
            }

            if session.status == .handedOff {
                VStack(alignment: .leading, spacing: DesignTokens.spaceMd) {
                    Label {
                        Text(verbatim: session.nextStepTitle.map { "Your answers went on to \($0)." } ?? "Your answers are saved.")
                            .foregroundStyle(DesignTokens.textPrimary)
                            .fixedSize(horizontal: false, vertical: true)
                    } icon: {
                        Image(systemName: "checkmark.circle.fill").foregroundStyle(DesignTokens.statusDone).accessibilityHidden(true)
                    }
                    .font(DesignTokens.typeHeadline)
                    if let onClose {
                        Button("Done", action: onClose)
                            .buttonStyle(ThemeButtonStyle(compact: false, expand: false))
                            .accessibilityIdentifier("skill.finished")
                    }
                }
                .padding(DesignTokens.spaceLg)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(colors.stepBlock, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous))
            }

            if let actionError {
                HStack(spacing: DesignTokens.spaceSm) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(.red)
                        .accessibilityHidden(true)
                    Text(verbatim: actionError)
                        .font(DesignTokens.typeFootnote)
                        .foregroundStyle(.red)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(.horizontal, DesignTokens.spaceMd)
                .padding(.vertical, DesignTokens.spaceSm)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(colors.stepBlock, in: RoundedRectangle(cornerRadius: DesignTokens.radiusGroup, style: .continuous))
            }

            SkillThreadStepView(
                session: session,
                specPresentation: specPresentation,
                isInspectorOpen: showInspector,
                onToggleInspector: allowInlineToggle ? { showInspector.toggle() } : nil,
                onAction: handle
            )
            .disabled(actionBusy || movedOn)
        }
    }

    private func handle(_ action: SkillStepAction) {
        guard !actionBusy else { return }
        actionError = nil
        actionBusy = true
        Task { @MainActor in
            defer { actionBusy = false }
            do {
                session = try await onPerformAction(action).session
            } catch {
                let said = (error as? WorkflowEditError)?.said ?? (error as? LocalizedError)?.errorDescription
                    ?? "Your answer wasn’t confirmed. Check the connection and try again."
                do {
                    guard let now = try await onRead(), now.id == session.id else {
                        movedOn = true
                        actionError = "This step has moved on. Close it to see where the card is."
                        return
                    }
                    actionError = now.revision == session.revision ? said : "This step changed. This is the latest."
                    session = now
                } catch {
                    actionError = said
                }
            }
        }
    }
}
