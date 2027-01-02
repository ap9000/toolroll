import SwiftUI
import ToolrollShared

// MARK: - Generic Composable Thread Step Container

/// Renders any modular `kind: "skill"` step natively inside a Mac or iPhone thread by
/// composing only the reusable primitives declared in `session.primitives`.
/// Never hardcodes a one-off screen per skill.
public struct SkillThreadStepView: View {
    public enum SpecPresentation: Sendable {
        /// iPhone / compact width: collapsible pill anchored beneath the step header that opens a brief sheet.
        case compactPill
        /// Mac with side inspector: live spec is hosted in an optional side inspector pane, not duplicated inline.
        case externalInspector
        /// Inline expandable card inside the thread.
        case inline
    }

    public let session: SkillStepSession
    public var specPresentation: SpecPresentation
    public var isInspectorOpen: Bool
    public var onToggleInspector: (() -> Void)?
    public var onAction: (SkillStepAction) -> Void

    @Environment(\.toolrollThemeColors) private var colors
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var showBriefSheet = false

    public init(
        session: SkillStepSession,
        specPresentation: SpecPresentation = .compactPill,
        isInspectorOpen: Bool = false,
        onToggleInspector: (() -> Void)? = nil,
        onAction: @escaping (SkillStepAction) -> Void
    ) {
        self.session = session
        self.specPresentation = specPresentation
        self.isInspectorOpen = isInspectorOpen
        self.onToggleInspector = onToggleInspector
        self.onAction = onAction
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: DesignTokens.spaceMd) {
            SkillStepHeaderView(
                session: session,
                specPresentation: specPresentation,
                isInspectorOpen: isInspectorOpen,
                onOpenBrief: { showBriefSheet = true },
                onToggleInspector: onToggleInspector
            )

            ForEach(Array(session.primitives.enumerated()), id: \.offset) { _, primitive in
                primitiveView(for: primitive)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("skill.step.\(session.stageId)")
        .sheet(isPresented: $showBriefSheet) {
            if let spec = session.liveSpec {
                NavigationStack {
                    ScrollView {
                        LiveSpecPreviewView(
                            spec: spec,
                            mode: .inline,
                            canApprove: session.canApproveBrief,
                            onApprove: {
                                showBriefSheet = false
                                onAction(.approveSpec(expectedRevision: session.revision))
                            }
                        )
                        .padding(DesignTokens.spaceLg)
                    }
                    .background(colors.surfaceWindow)
                    .navigationTitle(spec.title)
                    #if os(iOS)
                    .navigationBarTitleDisplayMode(.inline)
                    #endif
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("Done") { showBriefSheet = false }
                        }
                    }
                }
                #if os(iOS)
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
                #else
                .frame(minWidth: 480, minHeight: 420)
                #endif
            }
        }
    }

    @ViewBuilder
    private func primitiveView(for primitive: SkillUIPrimitive) -> some View {
        switch primitive {
        case .questionCard:
            if let payload = session.questionCard {
                QuestionInterrogationCard(
                    payload: payload,
                    spec: session.liveSpec,
                    sessionRevision: session.revision,
                    isHandedOff: session.status == .handedOff,
                    onAction: onAction
                )
            }
        case .liveSpec:
            if let spec = session.liveSpec, specPresentation == .inline {
                LiveSpecPreviewView(
                    spec: spec,
                    mode: .inline,
                    canApprove: session.canApproveBrief,
                    onApprove: { onAction(.approveSpec(expectedRevision: session.revision)) }
                )
            }
        case .abPicker:
            if let payload = session.abPicker {
                ABVisualPickerCard(
                    payload: payload,
                    sessionRevision: session.revision,
                    onAction: onAction
                )
            }
        case .unknown:
            Text("Update Toolroll to see this part of the step.")
                .font(DesignTokens.typeCallout)
                .foregroundStyle(DesignTokens.textSecondary)
        }
    }
}

// MARK: - Quiet Native Step Header

public struct SkillStepHeaderView: View {
    public let session: SkillStepSession
    public let specPresentation: SkillThreadStepView.SpecPresentation
    public let isInspectorOpen: Bool
    public let onOpenBrief: () -> Void
    public let onToggleInspector: (() -> Void)?

    @Environment(\.toolrollThemeColors) private var colors

    public var body: some View {
        VStack(alignment: .leading, spacing: DesignTokens.spaceSm) {
            HStack(spacing: DesignTokens.spaceSm) {
                statusBadge
                Text(verbatim: "Step \(session.stepIndex) of \(session.stepCount)")
                    .font(DesignTokens.typeFootnote.weight(.medium))
                    .foregroundStyle(DesignTokens.textSecondary)
                    .monospacedDigit()
                Text(verbatim: "·")
                    .foregroundStyle(DesignTokens.textTertiary)
                    .accessibilityHidden(true)
                Text(verbatim: session.stepTitle)
                    .font(DesignTokens.typeHeadline)
                    .foregroundStyle(DesignTokens.textPrimary)
                Spacer(minLength: 0)
                if specPresentation == .externalInspector, session.liveSpec != nil, let onToggleInspector {
                    Button(action: onToggleInspector) {
                        Label(isInspectorOpen ? "Hide Brief" : "Show Brief", systemImage: "sidebar.right")
                            .font(DesignTokens.typeFootnote.weight(.medium))
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(DesignTokens.tintAction)
                    .accessibilityIdentifier("skill.brief.toggleInspector")
                }
            }

            if specPresentation == .compactPill, let spec = session.liveSpec {
                Button(action: onOpenBrief) {
                    HStack(spacing: DesignTokens.spaceSm) {
                        Image(systemName: spec.locked ? "lock.doc.fill" : "doc.text")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(spec.locked ? DesignTokens.statusDone : DesignTokens.tintAction)
                            .accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(verbatim: spec.title)
                                .font(DesignTokens.typeFootnote.weight(.semibold))
                                .foregroundStyle(DesignTokens.textPrimary)
                                .lineLimit(1)
                            Text(verbatim: spec.locked
                                 ? spec.nextStepTitle.map { "Approved · Passed to \($0)" } ?? "Approved"
                                 : "\(spec.filledSectionCount) of \(spec.sections.count) sections filled · Tap to inspect")
                                .font(DesignTokens.typeCaption)
                                .foregroundStyle(DesignTokens.textSecondary)
                                .lineLimit(1)
                        }
                        Spacer(minLength: 4)
                        Image(systemName: "chevron.right")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(DesignTokens.textTertiary)
                            .accessibilityHidden(true)
                    }
                    .padding(.horizontal, DesignTokens.spaceMd)
                    .padding(.vertical, DesignTokens.spaceSm)
                    .frame(minHeight: DesignTokens.targetTouch)
                    .background(colors.surfaceCell, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous))
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("skill.brief.pill")
            }
        }
    }

    private var statusBadge: some View {
        let (symbol, fill, ink): (String, Color, Color) = switch session.status {
        case .waiting: ("questionmark", DesignTokens.statusNeeds, DesignTokens.statusOnNeeds)
        case .ready: ("ellipsis", DesignTokens.statusWorking, DesignTokens.statusOnFill)
        case .handedOff: ("checkmark", DesignTokens.statusDone, DesignTokens.statusOnFill)
        }
        return Image(systemName: symbol)
            .font(.system(size: 9, weight: .bold))
            .foregroundStyle(ink)
            .frame(width: 18, height: 18)
            .background(fill, in: Circle())
            .accessibilityHidden(true)
    }
}

// MARK: - Primitive 1: Question / Interrogation Card

public struct QuestionInterrogationCard: View {
    public let payload: SkillQuestionCardPayload
    public let spec: SkillLiveSpecPayload?
    public let sessionRevision: Int
    public let isHandedOff: Bool
    public let onAction: (SkillStepAction) -> Void

    @Environment(\.toolrollThemeColors) private var colors
    @State private var customReply = ""
    @State private var questionExpanded = true
    @State private var selectedChoiceID: String?
    @State private var showAnswered = false

    public init(
        payload: SkillQuestionCardPayload,
        spec: SkillLiveSpecPayload?,
        sessionRevision: Int,
        isHandedOff: Bool,
        onAction: @escaping (SkillStepAction) -> Void
    ) {
        self.payload = payload
        self.spec = spec
        self.sessionRevision = sessionRevision
        self.isHandedOff = isHandedOff
        self.onAction = onAction
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: DesignTokens.spaceMd) {
            if payload.answeredCount > 0 {
                answeredSummary
            }

            if !isHandedOff, let question = payload.activeQuestion, !payload.allAnswered {
                activeQuestionBlock(question)
            } else if let spec, !spec.locked, !isHandedOff {
                readyToApproveBlock(spec)
            }
        }
        .padding(DesignTokens.spaceLg)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            payload.allAnswered || isHandedOff ? colors.stepBlock : DesignTokens.surfaceQuestion,
            in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous)
        )
        .onChange(of: payload.activeQuestion?.id) { customReply = "" }
        .accessibilityIdentifier("skill.primitive.questionCard")
    }

    private var answeredSummary: some View {
        VStack(alignment: .leading, spacing: DesignTokens.spaceXs) {
            Button {
                showAnswered.toggle()
            } label: {
                HStack(spacing: DesignTokens.spaceSm) {
                    Image(systemName: "checkmark.circle.fill")
                        .font(.system(size: 13))
                        .foregroundStyle(DesignTokens.statusDone)
                        .accessibilityHidden(true)
                    Text(verbatim: "\(payload.answeredCount) of \(payload.questions.count) answered")
                        .font(DesignTokens.typeFootnote.weight(.medium))
                        .foregroundStyle(DesignTokens.textSecondary)
                        .monospacedDigit()
                    Spacer(minLength: 0)
                    Image(systemName: showAnswered ? "chevron.up" : "chevron.down")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(DesignTokens.textTertiary)
                        .accessibilityHidden(true)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if showAnswered {
                VStack(alignment: .leading, spacing: DesignTokens.spaceXs) {
                    ForEach(payload.questions.filter { $0.answer != nil }) { q in
                        let chosen = q.answer?.choiceId.flatMap { id in q.choices.first { $0.id == id }?.label }
                        let display = chosen ?? q.answer?.customText ?? "Answered"
                        VStack(alignment: .leading, spacing: 2) {
                            Text(verbatim: q.prompt)
                                .font(DesignTokens.typeCaption)
                                .foregroundStyle(DesignTokens.textSecondary)
                            Text(verbatim: display)
                                .font(DesignTokens.typeFootnote.weight(.medium))
                                .foregroundStyle(DesignTokens.textPrimary)
                        }
                        .padding(.top, 4)
                    }
                }
            }
        }
    }

    private func activeQuestionBlock(_ question: SkillQuestion) -> some View {
        let indexLabel = "\(min(payload.currentIndex + 1, payload.questions.count))/\(payload.questions.count)"
        let defaultID = question.choices.first(where: { $0.recommended == true })?.id ?? question.choices.first?.id
        let activeID = question.choices.contains(where: { $0.id == selectedChoiceID }) ? selectedChoiceID : defaultID
        let hasCustom = !customReply.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let canSubmit = hasCustom || activeID != nil
        let isLast = payload.currentIndex + 1 >= payload.questions.count
        return VStack(alignment: .leading, spacing: -10) {
            QuestionDockTray(
                id: question.id,
                header: "Question \(min(payload.currentIndex + 1, payload.questions.count))",
                stepLabel: indexLabel,
                prompt: question.prompt,
                context: question.context,
                options: question.choices.map {
                    let detail = [$0.summary, $0.consequence].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
                    return .init($0.id, label: $0.label, detail: detail, recommended: $0.recommended == true)
                },
                dockedToComposer: true,
                selectedID: Binding(get: { activeID }, set: { selectedChoiceID = $0 }),
                expanded: $questionExpanded,
                onDecideForMe: {
                    onAction(.answerQuestion(
                        expectedRevision: sessionRevision,
                        questionId: question.id,
                        choiceId: nil,
                        customText: nil,
                        decideForMe: true
                    ))
                }
            )
            .zIndex(0)

            HStack(spacing: DesignTokens.spaceSm) {
                if question.allowCustomReply {
                    TextField("Or type your own answer…", text: $customReply, axis: .vertical)
                        .textFieldStyle(.plain)
                        .font(DesignTokens.typeBody)
                        .lineLimit(1...4)
                        .padding(.horizontal, DesignTokens.spaceMd)
                        .padding(.vertical, DesignTokens.spaceSm)
                        .frame(minHeight: 40)
                        .accessibilityIdentifier("skill.question.customInput")
                } else {
                    Text(question.choices.first(where: { $0.id == activeID })?.label ?? "Select an option")
                        .font(DesignTokens.typeFootnote.weight(.medium))
                        .foregroundStyle(DesignTokens.textSecondary)
                        .lineLimit(1)
                        .padding(.leading, DesignTokens.spaceMd)
                    Spacer(minLength: 8)
                }

                Button(isLast ? "Confirm" : "Next") {
                    let trimmed = customReply.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !trimmed.isEmpty {
                        onAction(.answerQuestion(
                            expectedRevision: sessionRevision,
                            questionId: question.id,
                            choiceId: nil,
                            customText: trimmed,
                            decideForMe: false
                        ))
                        customReply = ""
                    } else if let choiceId = activeID {
                        onAction(.answerQuestion(
                            expectedRevision: sessionRevision,
                            questionId: question.id,
                            choiceId: choiceId,
                            customText: nil,
                            decideForMe: false
                        ))
                    }
                }
                .disabled(!canSubmit)
                #if os(iOS)
                .buttonStyle(.borderedProminent)
                .buttonBorderShape(.capsule)
                #else
                .buttonStyle(.borderedProminent)
                #endif
                .padding(.trailing, DesignTokens.spaceSm)
                .accessibilityIdentifier("skill.question.customSend")
            }
            .frame(minHeight: 44)
            .background(colors.surfaceRaised, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 18, style: .continuous)
                    .strokeBorder(DesignTokens.separator, lineWidth: 0.5)
            )
            .zIndex(1)
        }
        .onChange(of: question.id, initial: true) { _, _ in
            questionExpanded = true
            selectedChoiceID = question.choices.first(where: { $0.recommended == true })?.id ?? question.choices.first?.id
        }
    }

    private func choiceButton(question: SkillQuestion, choice: SkillQuestionChoice) -> some View {
        let isRecommended = choice.recommended == true
        return Button {
            onAction(.answerQuestion(
                expectedRevision: sessionRevision,
                questionId: question.id,
                choiceId: choice.id,
                customText: nil,
                decideForMe: false
            ))
        } label: {
            VStack(alignment: .leading, spacing: 3) {
                HStack(alignment: .firstTextBaseline, spacing: DesignTokens.spaceSm) {
                    Text(verbatim: choice.label)
                        .font(DesignTokens.typeHeadline)
                        .foregroundStyle(isRecommended ? DesignTokens.statusOnFill : DesignTokens.textPrimary)
                        .multilineTextAlignment(.leading)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 4)
                    if isRecommended {
                        Text("Recommended")
                            .font(DesignTokens.typeCaption.weight(.semibold))
                            .foregroundStyle(DesignTokens.statusOnFill.opacity(0.92))
                    }
                }
                if let summary = choice.summary, !summary.isEmpty {
                    Text(verbatim: summary)
                        .font(DesignTokens.typeFootnote)
                        .foregroundStyle(isRecommended ? DesignTokens.statusOnFill.opacity(0.9) : DesignTokens.textSecondary)
                        .multilineTextAlignment(.leading)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if let consequence = choice.consequence, !consequence.isEmpty {
                    Text(verbatim: consequence)
                        .font(DesignTokens.typeCaption)
                        .foregroundStyle(isRecommended ? DesignTokens.statusOnFill.opacity(0.82) : DesignTokens.textSecondary)
                        .multilineTextAlignment(.leading)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .padding(.horizontal, DesignTokens.spaceMd)
            .padding(.vertical, 10)
            .frame(maxWidth: .infinity, minHeight: DesignTokens.targetTouch, alignment: .leading)
            .background(
                isRecommended ? DesignTokens.tintAction : colors.surfaceCell,
                in: RoundedRectangle(cornerRadius: DesignTokens.radiusGroup, style: .continuous)
            )
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("skill.choice.\(choice.id)")
    }

    private func readyToApproveBlock(_ spec: SkillLiveSpecPayload) -> some View {
        VStack(alignment: .leading, spacing: DesignTokens.spaceSm) {
            Text(verbatim: "Requirements ready")
                .font(DesignTokens.typeHeadline)
                .foregroundStyle(DesignTokens.textPrimary)
            Text(verbatim: spec.nextStepTitle.map { "Lock this brief and pass it straight into \($0)." } ?? "Lock this brief and continue.")
                .font(DesignTokens.typeCallout)
                .foregroundStyle(DesignTokens.textSecondary)
            Button(spec.approveLabel) {
                onAction(.approveSpec(expectedRevision: sessionRevision))
            }
            .buttonStyle(ThemeButtonStyle(compact: false, expand: false))
            .accessibilityIdentifier("skill.spec.approve")
        }
    }
}

// MARK: - Primitive 2: Live Spec / Artifact Preview

public struct LiveSpecPreviewView: View {
    public enum Mode: Sendable { case inline, inspector }

    public let spec: SkillLiveSpecPayload
    public let mode: Mode
    public let canApprove: Bool
    public let onApprove: (() -> Void)?

    @Environment(\.toolrollThemeColors) private var colors

    public init(spec: SkillLiveSpecPayload, mode: Mode = .inline, canApprove: Bool = false, onApprove: (() -> Void)? = nil) {
        self.spec = spec
        self.mode = mode
        self.canApprove = canApprove
        self.onApprove = onApprove
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: DesignTokens.spaceMd) {
            HStack(alignment: .firstTextBaseline, spacing: DesignTokens.spaceSm) {
                Image(systemName: spec.locked ? "lock.doc.fill" : "doc.text.fill")
                    .foregroundStyle(spec.locked ? DesignTokens.statusDone : DesignTokens.tintAction)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: spec.title)
                        .font(DesignTokens.typeHeadline)
                        .foregroundStyle(DesignTokens.textPrimary)
                    if let subtitle = spec.subtitle, !subtitle.isEmpty {
                        Text(verbatim: subtitle)
                            .font(DesignTokens.typeFootnote)
                            .foregroundStyle(DesignTokens.textSecondary)
                    }
                }
                Spacer(minLength: 0)
                statusPill
            }

            VStack(alignment: .leading, spacing: DesignTokens.spaceMd) {
                ForEach(spec.sections) { section in
                    VStack(alignment: .leading, spacing: 3) {
                        HStack(spacing: 6) {
                            sectionMark(section.status)
                            Text(verbatim: section.heading)
                                .font(DesignTokens.typeFootnote.weight(.semibold))
                                .foregroundStyle(section.status == .pending ? DesignTokens.textSecondary : DesignTokens.textPrimary)
                        }
                        Text(verbatim: section.body)
                            .font(DesignTokens.typeCallout)
                            .foregroundStyle(section.status == .pending ? DesignTokens.textSecondary : DesignTokens.textPrimary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }

            if !spec.locked, let onApprove {
                Divider()
                HStack(spacing: DesignTokens.spaceSm) {
                    if let next = spec.nextStepTitle {
                        Text(verbatim: "Next: \(next)")
                            .font(DesignTokens.typeFootnote)
                            .foregroundStyle(DesignTokens.textSecondary)
                    }
                    Spacer(minLength: 0)
                    Button(spec.approveLabel, action: onApprove)
                        .buttonStyle(ThemeButtonStyle(compact: mode == .inspector, expand: false))
                        .disabled(!canApprove)
                        .accessibilityIdentifier("skill.spec.inspectorApprove")
                }
            } else if let digest = spec.digest {
                HStack(spacing: DesignTokens.spaceSm) {
                    Text("Version ID")
                        .font(DesignTokens.typeCaption)
                        .foregroundStyle(DesignTokens.textSecondary)
                    Text(verbatim: digest)
                        .font(DesignTokens.typeMono)
                        .foregroundStyle(DesignTokens.textSecondary)
                }
            }
        }
        .padding(DesignTokens.spaceLg)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            mode == .inspector ? colors.surfaceContent : colors.surfaceCell,
            in: RoundedRectangle(cornerRadius: mode == .inspector ? 0 : DesignTokens.radiusCard, style: .continuous)
        )
        .accessibilityIdentifier("skill.primitive.liveSpec")
    }

    private var statusPill: some View {
        Text(spec.locked ? "Locked" : "\(spec.filledSectionCount)/\(spec.sections.count)")
            .font(DesignTokens.typeCaption.weight(.semibold))
            .monospacedDigit()
            .foregroundStyle(spec.locked ? DesignTokens.statusDone : DesignTokens.textSecondary)
            .padding(.horizontal, DesignTokens.spaceSm)
            .padding(.vertical, 3)
            .background(colors.surfaceField, in: Capsule())
    }

    @ViewBuilder
    private func sectionMark(_ status: SkillLiveSpecSection.Status) -> some View {
        switch status {
        case .locked:
            Image(systemName: "checkmark.circle.fill")
                .font(.system(size: 11))
                .foregroundStyle(DesignTokens.statusDone)
                .accessibilityHidden(true)
        case .draft:
            Image(systemName: "circle.inset.filled")
                .font(.system(size: 11))
                .foregroundStyle(DesignTokens.tintAction)
                .accessibilityHidden(true)
        case .pending:
            Image(systemName: "circle")
                .font(.system(size: 11))
                .foregroundStyle(DesignTokens.textTertiary)
                .accessibilityHidden(true)
        }
    }
}
