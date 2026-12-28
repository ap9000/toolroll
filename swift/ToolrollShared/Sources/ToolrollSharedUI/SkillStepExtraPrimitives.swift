import SwiftUI
import ToolrollShared

// MARK: - Primitive 3: A/B/C Visual Picker (Toolroll Canvas Pages)

public struct ABVisualPickerCard: View {
    public let payload: SkillABPickerPayload
    public let sessionRevision: Int
    public let nextStepTitle: String?
    public let onOpenCanvasPage: ((String) -> Void)?
    public let onAction: (SkillStepAction) -> Void

    @Environment(\.toolrollThemeColors) private var colors
    @State private var focusedOptionId: String

    public init(
        payload: SkillABPickerPayload,
        sessionRevision: Int,
        nextStepTitle: String?,
        onOpenCanvasPage: ((String) -> Void)? = nil,
        onAction: @escaping (SkillStepAction) -> Void
    ) {
        self.payload = payload
        self.sessionRevision = sessionRevision
        self.nextStepTitle = nextStepTitle
        self.onOpenCanvasPage = onOpenCanvasPage
        self.onAction = onAction
        _focusedOptionId = State(initialValue: payload.selectedOptionId ?? payload.options.first?.id ?? "A")
    }

    private var activeOption: SkillABOption? {
        payload.options.first { $0.id == focusedOptionId } ?? payload.selectedOption
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: DesignTokens.spaceMd) {
            VStack(alignment: .leading, spacing: 3) {
                Text(verbatim: payload.title)
                    .font(DesignTokens.typeTitle2)
                    .foregroundStyle(DesignTokens.textPrimary)
                Text(verbatim: payload.prompt)
                    .font(DesignTokens.typeCallout)
                    .foregroundStyle(DesignTokens.textSecondary)
            }

            Picker("Design option", selection: $focusedOptionId) {
                ForEach(payload.options) { option in
                    Text(verbatim: option.recommended == true ? "\(option.badge) ★" : option.badge)
                        .tag(option.id)
                }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .onChange(of: focusedOptionId) { _, newValue in
                if !payload.locked {
                    onAction(.selectOption(expectedRevision: sessionRevision, optionId: newValue, lockAndContinue: false))
                }
            }
            .accessibilityIdentifier("skill.abPicker.segmented")

            if let option = activeOption {
                VStack(alignment: .leading, spacing: DesignTokens.spaceSm) {
                    canvasWireframePreview(option)

                    HStack(alignment: .firstTextBaseline, spacing: DesignTokens.spaceSm) {
                        Text(verbatim: option.title)
                            .font(DesignTokens.typeHeadline)
                            .foregroundStyle(DesignTokens.textPrimary)
                        Spacer(minLength: 4)
                        if option.recommended == true {
                            Text("Recommended")
                                .font(DesignTokens.typeCaption.weight(.semibold))
                                .foregroundStyle(DesignTokens.tintAction)
                        }
                    }

                    Text(verbatim: option.summary)
                        .font(DesignTokens.typeCallout)
                        .foregroundStyle(DesignTokens.textSecondary)
                        .fixedSize(horizontal: false, vertical: true)

                    VStack(alignment: .leading, spacing: 4) {
                        ForEach(option.pros, id: \.self) { pro in
                            HStack(alignment: .top, spacing: 6) {
                                Image(systemName: "plus.circle.fill")
                                    .font(.system(size: 11))
                                    .foregroundStyle(DesignTokens.diffAdded)
                                    .padding(.top, 2)
                                    .accessibilityHidden(true)
                                Text(verbatim: pro)
                                    .font(DesignTokens.typeFootnote)
                                    .foregroundStyle(DesignTokens.textPrimary)
                            }
                        }
                        ForEach(option.cons, id: \.self) { con in
                            HStack(alignment: .top, spacing: 6) {
                                Image(systemName: "minus.circle")
                                    .font(.system(size: 11))
                                    .foregroundStyle(DesignTokens.textSecondary)
                                    .padding(.top, 2)
                                    .accessibilityHidden(true)
                                Text(verbatim: con)
                                    .font(DesignTokens.typeFootnote)
                                    .foregroundStyle(DesignTokens.textSecondary)
                            }
                        }
                    }
                    .padding(.top, 2)
                }

                HStack(spacing: DesignTokens.spaceSm) {
                    if let slug = payload.pageSlug, let onOpenCanvasPage {
                        Button("Open in Canvas") { onOpenCanvasPage(slug) }
                            .buttonStyle(.bordered)
                    }
                    Spacer(minLength: 0)
                    if payload.locked {
                        Label("Locked for \(nextStepTitle ?? "Build")", systemImage: "checkmark.circle.fill")
                            .font(DesignTokens.typeFootnote.weight(.semibold))
                            .foregroundStyle(DesignTokens.statusDone)
                    } else {
                        Button("Choose \(option.badge) & Continue") {
                            onAction(.selectOption(expectedRevision: sessionRevision, optionId: option.id, lockAndContinue: true))
                        }
                        .buttonStyle(ThemeButtonStyle(compact: false, expand: false))
                        .accessibilityIdentifier("skill.abPicker.confirm")
                    }
                }
            }
        }
        .padding(DesignTokens.spaceLg)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(colors.surfaceCell, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous))
        .accessibilityIdentifier("skill.primitive.abPicker")
    }

    /// Clean native schematic preview of the Canvas Page option layout (no nested outlines).
    private func canvasWireframePreview(_ option: SkillABOption) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Image(systemName: "rectangle.on.rectangle")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(DesignTokens.tintAction)
                    .accessibilityHidden(true)
                Text(verbatim: "Canvas Page · \(option.badge)")
                    .font(DesignTokens.typeCaption.weight(.semibold))
                    .foregroundStyle(DesignTokens.textSecondary)
                Spacer(minLength: 0)
                if let slug = payload.pageSlug {
                    Text(verbatim: slug)
                        .font(DesignTokens.typeMono)
                        .foregroundStyle(DesignTokens.textTertiary)
                        .lineLimit(1)
                }
            }
            if let hint = option.previewHint {
                Text(verbatim: hint)
                    .font(DesignTokens.typeFootnote)
                    .foregroundStyle(DesignTokens.textPrimary)
            }
        }
        .padding(DesignTokens.spaceMd)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
    }
}

// MARK: - Primitive 4: Diff & Findings Triage Card

public struct DiffFindingsTriageCard: View {
    public let payload: SkillDiffTriagePayload
    public let sessionRevision: Int
    public let nextStepTitle: String?
    public let isPrimaryAction: Bool
    public let onAction: (SkillStepAction) -> Void

    @Environment(\.toolrollThemeColors) private var colors

    public init(
        payload: SkillDiffTriagePayload,
        sessionRevision: Int,
        nextStepTitle: String?,
        isPrimaryAction: Bool = true,
        onAction: @escaping (SkillStepAction) -> Void
    ) {
        self.payload = payload
        self.sessionRevision = sessionRevision
        self.nextStepTitle = nextStepTitle
        self.isPrimaryAction = isPrimaryAction
        self.onAction = onAction
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: DesignTokens.spaceMd) {
            HStack(spacing: DesignTokens.spaceSm) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Review Findings")
                        .font(DesignTokens.typeTitle2)
                        .foregroundStyle(DesignTokens.textPrimary)
                    Text(verbatim: payload.summary)
                        .font(DesignTokens.typeFootnote)
                        .foregroundStyle(DesignTokens.textSecondary)
                }
                Spacer(minLength: 0)
                if payload.filesChanged > 0 {
                    VStack(alignment: .trailing, spacing: 2) {
                        Text(verbatim: "\(payload.filesChanged) files")
                            .font(DesignTokens.typeCaption.weight(.medium))
                            .foregroundStyle(DesignTokens.textSecondary)
                        HStack(spacing: 4) {
                            Text(verbatim: "+\(payload.additions)")
                                .font(DesignTokens.typeMono)
                                .foregroundStyle(DesignTokens.diffAdded)
                            Text(verbatim: "−\(payload.deletions)")
                                .font(DesignTokens.typeMono)
                                .foregroundStyle(DesignTokens.diffRemoved)
                        }
                    }
                }
            }

            VStack(alignment: .leading, spacing: DesignTokens.spaceSm) {
                ForEach(payload.findings) { finding in
                    findingRow(finding)
                }
            }

            HStack(spacing: DesignTokens.spaceSm) {
                Text(verbatim: "\(payload.resolvedCount) of \(payload.findings.count) triaged")
                    .font(DesignTokens.typeFootnote)
                    .foregroundStyle(DesignTokens.textSecondary)
                    .monospacedDigit()
                Spacer(minLength: 0)
                if isPrimaryAction {
                    Button(payload.fixCount > 0 ? "Send \(payload.fixCount) Fix to Build" : "Continue to \(nextStepTitle ?? "Launch")") {
                        onAction(.completeTriage(expectedRevision: sessionRevision))
                    }
                    .buttonStyle(ThemeButtonStyle(compact: false, expand: false))
                    .accessibilityIdentifier("skill.diffTriage.complete")
                } else {
                    Button(payload.fixCount > 0 ? "Send \(payload.fixCount) Fix to Build" : "Apply triage") {
                        onAction(.completeTriage(expectedRevision: sessionRevision))
                    }
                    .buttonStyle(.bordered)
                    .accessibilityIdentifier("skill.diffTriage.complete")
                }
            }
        }
        .padding(DesignTokens.spaceLg)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(colors.surfaceCell, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous))
        .accessibilityIdentifier("skill.primitive.diffTriage")
    }

    private func findingRow(_ finding: SkillDiffFinding) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Image(systemName: finding.severity == .high ? "exclamationmark.triangle.fill" : "info.circle.fill")
                    .font(.system(size: 12))
                    .foregroundStyle(finding.severity == .high ? DesignTokens.statusFailed : DesignTokens.textSecondary)
                    .accessibilityHidden(true)
                Text(verbatim: finding.title)
                    .font(DesignTokens.typeHeadline)
                    .foregroundStyle(DesignTokens.textPrimary)
                Spacer(minLength: 0)
                Text(verbatim: finding.decision.rawValue.capitalized)
                    .font(DesignTokens.typeCaption.weight(.medium))
                    .foregroundStyle(decisionColor(finding.decision))
            }

            Text(verbatim: finding.line.map { "\(finding.file):\($0)" } ?? finding.file)
                .font(DesignTokens.typeMono)
                .foregroundStyle(DesignTokens.textSecondary)
                .lineLimit(1)
                .truncationMode(.middle)

            Text(verbatim: finding.detail)
                .font(DesignTokens.typeFootnote)
                .foregroundStyle(DesignTokens.textPrimary)
                .fixedSize(horizontal: false, vertical: true)

            HStack(spacing: DesignTokens.spaceSm) {
                triageButton(finding: finding, decision: .accept, label: "Accept")
                triageButton(finding: finding, decision: .fix, label: "Fix")
                triageButton(finding: finding, decision: .dismiss, label: "Dismiss")
            }
            .padding(.top, 2)
        }
        .padding(DesignTokens.spaceMd)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
    }

    private func triageButton(finding: SkillDiffFinding, decision: SkillDiffFinding.Decision, label: String) -> some View {
        let selected = finding.decision == decision
        return Button(label) {
            onAction(.triageFinding(expectedRevision: sessionRevision, findingId: finding.id, decision: decision))
        }
        .buttonStyle(.plain)
        .font(DesignTokens.typeFootnote.weight(selected ? .semibold : .medium))
        .foregroundStyle(selected ? DesignTokens.statusOnFill : DesignTokens.textPrimary)
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .frame(minHeight: 32)
        .background(selected ? DesignTokens.tintAction : colors.surfaceCell, in: Capsule())
        .accessibilityIdentifier("skill.finding.\(finding.id).\(decision.rawValue)")
    }

    private func decisionColor(_ decision: SkillDiffFinding.Decision) -> Color {
        switch decision {
        case .accept: return DesignTokens.statusDone
        case .fix: return DesignTokens.statusFailed
        case .dismiss, .pending: return DesignTokens.textSecondary
        }
    }
}

// MARK: - Primitive 5: Approval / Passkey Gate

public struct ApprovalPasskeyGateCard: View {
    public let payload: SkillApprovalGatePayload
    public let sessionRevision: Int
    public let onAction: (SkillStepAction) -> Void

    @Environment(\.toolrollThemeColors) private var colors

    public init(payload: SkillApprovalGatePayload, sessionRevision: Int, onAction: @escaping (SkillStepAction) -> Void) {
        self.payload = payload
        self.sessionRevision = sessionRevision
        self.onAction = onAction
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: DesignTokens.spaceMd) {
            VStack(alignment: .leading, spacing: 3) {
                Text(verbatim: payload.outcome)
                    .font(DesignTokens.typeTitle2)
                    .foregroundStyle(DesignTokens.textPrimary)
                Text(verbatim: payload.summary)
                    .font(DesignTokens.typeCallout)
                    .foregroundStyle(DesignTokens.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if !payload.facts.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(payload.facts) { fact in
                        HStack(alignment: .firstTextBaseline, spacing: DesignTokens.spaceSm) {
                            Text(verbatim: fact.label)
                                .font(DesignTokens.typeFootnote)
                                .foregroundStyle(DesignTokens.textSecondary)
                                .frame(width: 110, alignment: .leading)
                            Text(verbatim: fact.value)
                                .font(DesignTokens.typeFootnote.weight(.medium))
                                .foregroundStyle(DesignTokens.textPrimary)
                            Spacer(minLength: 0)
                        }
                    }
                }
            }

            VStack(alignment: .leading, spacing: 6) {
                ForEach(payload.checks) { check in
                    HStack(spacing: DesignTokens.spaceSm) {
                        checkIcon(check.status)
                        Text(verbatim: check.name)
                            .font(DesignTokens.typeFootnote)
                            .foregroundStyle(DesignTokens.textPrimary)
                        Spacer(minLength: 0)
                    }
                }
            }
            .padding(DesignTokens.spaceMd)
            .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))

            HStack(spacing: DesignTokens.spaceSm) {
                Text(verbatim: "Digest \(payload.digest)")
                    .font(DesignTokens.typeMono)
                    .foregroundStyle(DesignTokens.textSecondary)
                Spacer(minLength: 0)
                if payload.approved {
                    Label("Approved", systemImage: "checkmark.seal.fill")
                        .font(DesignTokens.typeFootnote.weight(.semibold))
                        .foregroundStyle(DesignTokens.statusDone)
                } else {
                    Button {
                        onAction(.approveGate(expectedRevision: sessionRevision, confirmationDigest: payload.digest))
                    } label: {
                        #if os(iOS)
                        Label(payload.requiresPasskey ? "Approve with Face ID" : "Approve & Launch", systemImage: payload.requiresPasskey ? "faceid" : "checkmark")
                        #else
                        Label(payload.requiresPasskey ? "Approve with Touch ID" : "Approve & Launch", systemImage: payload.requiresPasskey ? "touchid" : "checkmark")
                        #endif
                    }
                    .disabled(payload.hasFailedCheck)
                    .buttonStyle(ThemeButtonStyle(compact: false, expand: false))
                    .accessibilityIdentifier("skill.approvalGate.approve")
                }
            }
        }
        .padding(DesignTokens.spaceLg)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(colors.surfaceCell, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous))
        .accessibilityIdentifier("skill.primitive.approvalGate")
    }

    @ViewBuilder
    private func checkIcon(_ status: SkillApprovalCheck.Status) -> some View {
        switch status {
        case .passed:
            Image(systemName: "checkmark.circle.fill").foregroundStyle(DesignTokens.statusDone)
        case .failed:
            Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(DesignTokens.statusFailed)
        case .running:
            Image(systemName: "ellipsis.circle.fill").foregroundStyle(DesignTokens.statusWorking)
        case .pending:
            Image(systemName: "circle").foregroundStyle(DesignTokens.textTertiary)
        }
    }
}

// MARK: - Primitive 6: Screenshot / Verification Gallery

public struct ScreenshotGalleryCard: View {
    public let payload: SkillScreenshotGalleryPayload

    @Environment(\.toolrollThemeColors) private var colors
    @State private var inspecting: SkillScreenshotCapture?

    public init(payload: SkillScreenshotGalleryPayload) {
        self.payload = payload
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: DesignTokens.spaceSm) {
            HStack {
                Text(verbatim: payload.title)
                    .font(DesignTokens.typeHeadline)
                    .foregroundStyle(DesignTokens.textPrimary)
                Spacer(minLength: 0)
                Text(verbatim: "\(payload.captures.count) captures")
                    .font(DesignTokens.typeCaption)
                    .foregroundStyle(DesignTokens.textSecondary)
                    .monospacedDigit()
            }

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: DesignTokens.spaceSm) {
                    ForEach(payload.captures) { capture in
                        Button { inspecting = capture } label: {
                            VStack(alignment: .leading, spacing: 6) {
                                HStack(spacing: 4) {
                                    Image(systemName: capture.device == .iphone ? "iphone" : capture.device == .mac ? "laptopcomputer" : "globe")
                                        .font(.system(size: 11, weight: .semibold))
                                        .foregroundStyle(DesignTokens.tintAction)
                                    Text(verbatim: capture.viewport)
                                        .font(DesignTokens.typeMono)
                                        .foregroundStyle(DesignTokens.textSecondary)
                                    Spacer(minLength: 0)
                                    if capture.verified {
                                        Image(systemName: "checkmark.seal.fill")
                                            .font(.system(size: 11))
                                            .foregroundStyle(DesignTokens.statusDone)
                                    }
                                }
                                Text(verbatim: capture.caption)
                                    .font(DesignTokens.typeFootnote.weight(.medium))
                                    .foregroundStyle(DesignTokens.textPrimary)
                                    .lineLimit(2)
                                    .multilineTextAlignment(.leading)
                            }
                            .padding(DesignTokens.spaceMd)
                            .frame(width: 210, alignment: .leading)
                            .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
        .padding(DesignTokens.spaceLg)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(colors.surfaceCell, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous))
        .accessibilityIdentifier("skill.primitive.screenshotGallery")
        .sheet(item: $inspecting) { capture in
            VStack(alignment: .leading, spacing: DesignTokens.spaceMd) {
                Text(verbatim: capture.caption).font(DesignTokens.typeTitle2)
                Text(verbatim: "\(capture.device.rawValue.capitalized) · \(capture.viewport)").font(DesignTokens.typeMono).foregroundStyle(DesignTokens.textSecondary)
                Spacer()
                Button("Done") { inspecting = nil }.buttonStyle(.borderedProminent)
            }
            .padding(DesignTokens.spaceXl)
            #if os(macOS)
            .frame(minWidth: 360, minHeight: 220)
            #endif
        }
    }
}

// MARK: - Primitive 7: Secret Input Card (Masked / 1Password Reference)

public struct SecretInputCard: View {
    public let payload: SkillSecretInputPayload
    public let sessionRevision: Int
    public let onAction: (SkillStepAction) -> Void

    @Environment(\.toolrollThemeColors) private var colors
    @State private var useOnePassword = true
    @State private var onePasswordRef = ""
    @State private var maskedSecret = ""
    @State private var destination: SkillSecretInputPayload.Destination

    public init(payload: SkillSecretInputPayload, sessionRevision: Int, onAction: @escaping (SkillStepAction) -> Void) {
        self.payload = payload
        self.sessionRevision = sessionRevision
        self.onAction = onAction
        _destination = State(initialValue: payload.destination)
        _onePasswordRef = State(initialValue: payload.onePasswordRef ?? "")
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: DesignTokens.spaceMd) {
            HStack(spacing: DesignTokens.spaceSm) {
                Image(systemName: "key.fill")
                    .foregroundStyle(DesignTokens.tintAction)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: payload.label)
                        .font(DesignTokens.typeHeadline)
                        .foregroundStyle(DesignTokens.textPrimary)
                    Text(verbatim: payload.secretName)
                        .font(DesignTokens.typeMono)
                        .foregroundStyle(DesignTokens.textSecondary)
                }
                Spacer(minLength: 0)
                if payload.saved {
                    Label("Saved", systemImage: "checkmark.circle.fill")
                        .font(DesignTokens.typeCaption.weight(.semibold))
                        .foregroundStyle(DesignTokens.statusDone)
                }
            }

            Text(verbatim: payload.why)
                .font(DesignTokens.typeCallout)
                .foregroundStyle(DesignTokens.textSecondary)

            #if os(iOS)
            if let note = payload.macOnlyNote {
                Text(verbatim: note)
                    .font(DesignTokens.typeFootnote)
                    .foregroundStyle(DesignTokens.textSecondary)
            }
            #else
            Picker("Input method", selection: $useOnePassword) {
                Text("1Password reference").tag(true)
                Text("Paste secret (masked)").tag(false)
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            #endif

            if useOnePassword {
                TextField("op://Private/Stripe/webhook-secret", text: $onePasswordRef)
                    .textFieldStyle(.plain)
                    .font(DesignTokens.typeMono)
                    .padding(DesignTokens.spaceSm)
                    .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
                    .accessibilityIdentifier("skill.secret.opRef")
            } else {
                #if os(macOS)
                SecureField("Paste secret value (stored locally, never logged)", text: $maskedSecret)
                    .textFieldStyle(.plain)
                    .font(DesignTokens.typeMono)
                    .padding(DesignTokens.spaceSm)
                    .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
                    .accessibilityIdentifier("skill.secret.masked")
                #endif
            }

            HStack {
                Picker("Store in", selection: $destination) {
                    ForEach(SkillSecretInputPayload.Destination.allCases, id: \.self) { dest in
                        Text(verbatim: dest.label).tag(dest)
                    }
                }
                .pickerStyle(.menu)
                Spacer(minLength: 0)
                Button(payload.saved ? "Saved" : "Save credential") {
                    let ref = useOnePassword ? onePasswordRef.trimmingCharacters(in: .whitespacesAndNewlines) : nil
                    maskedSecret = ""
                    onAction(.confirmSecret(expectedRevision: sessionRevision, destination: destination, onePasswordRef: ref?.isEmpty == true ? nil : ref))
                }
                .disabled(payload.saved || (useOnePassword ? !onePasswordRef.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("op://") : maskedSecret.isEmpty))
                .buttonStyle(ThemeButtonStyle(compact: false, expand: false))
                .accessibilityIdentifier("skill.secret.save")
            }
        }
        .padding(DesignTokens.spaceLg)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(colors.surfaceCell, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous))
        .accessibilityIdentifier("skill.primitive.secretInput")
    }
}
