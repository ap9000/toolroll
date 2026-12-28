import SwiftUI
import ToolrollShared

/// Native in-thread modular skill workspace for both Mac and iPhone.
/// - On Mac: displays the thread conversation beside an optional collapsible Live Spec / Requirements Brief inspector (`HSplitView`).
/// - On iPhone: displays the thread conversation with a compact collapsible Live Spec pill right under the quiet step header.
/// Handles live interactive transitions (answering questions, "Decide for me", custom replies,
/// locking the brief on "Approve & Continue" and handing off straight into Mock A / B / C).
public struct SkillThreadWorkspaceView: View {
    public let threadTitle: String
    public let workflowSubtitle: String
    public let upstreamLabel: String?
    public let upstreamSummary: String?
    @State private var session: SkillStepSession
    @State private var showInspector: Bool
    @State private var handoffBanner: String?
    @State private var actionBusy = false
    @State private var actionError: String?
    public var onPerformAction: (@MainActor (SkillStepAction) async throws -> SkillStepActionResponse)?
    public var onCompleted: ((String?) -> Void)?
    public var onClose: (() -> Void)?

    @Environment(\.toolrollThemeColors) private var colors

    public init(
        threadTitle: String = "Offline Thread Sync",
        workflowSubtitle: String = "New Feature workflow",
        upstreamLabel: String? = nil,
        upstreamSummary: String? = "Research mapped the local SwiftData thread cache on iPhone and SQLite WAL reads on Mac, with zero blocking locks in the UI layer.",
        session: SkillStepSession,
        showInspector: Bool = true,
        onPerformAction: (@MainActor (SkillStepAction) async throws -> SkillStepActionResponse)? = nil,
        onCompleted: ((String?) -> Void)? = nil,
        onClose: (() -> Void)? = nil
    ) {
        self.threadTitle = threadTitle
        self.workflowSubtitle = workflowSubtitle
        self.upstreamLabel = upstreamLabel
        self.upstreamSummary = upstreamSummary
        _session = State(initialValue: session)
        _showInspector = State(initialValue: showInspector)
        self.onPerformAction = onPerformAction
        self.onCompleted = onCompleted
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
                        canApprove: !spec.locked && session.status != .handedOff,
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
            if let upstreamSummary, !upstreamSummary.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        Image(systemName: "checkmark.circle.fill")
                            .font(.system(size: 12))
                            .foregroundStyle(DesignTokens.statusDone)
                            .accessibilityHidden(true)
                        Text(verbatim: upstreamLabel ?? (session.stepIndex > 2 ? "Step 2 of 6 · Grill Me · Locked" : "Step 1 of 6 · Research · Done"))
                            .font(DesignTokens.typeFootnote.weight(.semibold))
                            .foregroundStyle(DesignTokens.textSecondary)
                    }
                    Text(verbatim: upstreamSummary)
                        .font(DesignTokens.typeCallout)
                        .foregroundStyle(DesignTokens.textPrimary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(DesignTokens.spaceMd)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(colors.surfaceCell, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous))
            }

            if let handoffBanner {
                HStack(spacing: DesignTokens.spaceSm) {
                    Image(systemName: "arrow.right.circle.fill")
                        .foregroundStyle(DesignTokens.statusDone)
                        .accessibilityHidden(true)
                    Text(verbatim: handoffBanner)
                        .font(DesignTokens.typeFootnote.weight(.medium))
                        .foregroundStyle(DesignTokens.textPrimary)
                }
                .padding(.horizontal, DesignTokens.spaceMd)
                .padding(.vertical, DesignTokens.spaceSm)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(colors.surfaceCell, in: RoundedRectangle(cornerRadius: DesignTokens.radiusGroup, style: .continuous))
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
                .background(colors.surfaceCell, in: RoundedRectangle(cornerRadius: DesignTokens.radiusGroup, style: .continuous))
            }

            SkillThreadStepView(
                session: session,
                specPresentation: specPresentation,
                isInspectorOpen: showInspector,
                onToggleInspector: allowInlineToggle ? { showInspector.toggle() } : nil,
                onAction: handle
            )
            .disabled(actionBusy)
        }
    }

    private func handle(_ action: SkillStepAction) {
        actionError = nil
        if let onPerformAction {
            guard !actionBusy else { return }
            actionBusy = true
            Task { @MainActor in
                defer { actionBusy = false }
                do {
                    let response = try await onPerformAction(action)
                    if let next = response.nextSession {
                        handoffBanner = "Locked \(session.stepTitle) outputs handed off to \(next.stepTitle)"
                        session = next
                    } else {
                        session = response.session
                        if let movedTo = response.movedTo {
                            handoffBanner = movedTo == "done"
                                ? "Workflow completed."
                                : "Locked \(session.stepTitle) outputs handed off to the next step."
                            onCompleted?(movedTo)
                        }
                    }
                } catch {
                    actionError = error.localizedDescription.isEmpty ? "Couldn’t update this step. Reload and try again." : error.localizedDescription
                }
            }
            return
        }
        let next = session.applying(action)
        if case .approveSpec = action, session.skillName == "grill-me" {
            handoffBanner = "Locked Requirements Brief handed off to Mock A / B / C"
            session = SkillStepSession.mockABCExample()
            return
        }
        session = next
    }
}
