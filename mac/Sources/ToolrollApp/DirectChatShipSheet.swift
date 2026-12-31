import SwiftUI
import ToolrollCore
import ToolrollSharedUI

private struct ApprovedChatShip {
    let shown: ChatShip
    let preview: DirectChatShipPreview
}

public struct DirectChatShipSheet: View {
    @Bindable var store: WorkbenchStore
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @State private var selectedMode: String = "ship"
    @State private var titleDraft: String = ""
    @State private var goalDraft: String = ""
    @State private var seededShip: UUID?
    @State private var showDetails: Bool = false
    @State private var isSubmitting: Bool = false
    @State private var stepUpPrompt: PasswordRequest<ApprovedChatShip>? = nil

    public init(store: WorkbenchStore) {
        self.store = store
    }

    private var preview: DirectChatShipPreview? {
        store.chatShipPreview
    }

    private var needsRepreview: Bool {
        guard let preview else { return false }
        return preview.mode != selectedMode
            || preview.title != titleDraft
            || preview.goal != goalDraft
    }

    private var primaryButtonLabel: String {
        if needsRepreview { return "Update preview" }
        if selectedMode == "ship" {
            return preview?.githubRepo != nil ? "Open and merge PR" : "Merge changes"
        }
        return "Save branch"
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            HairlineDivider()

            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if store.isLoadingChatShipPreview && preview == nil {
                        HStack(spacing: 10) {
                            ProgressView().controlSize(.small)
                            Text("Preparing changes…")
                                .font(.system(size: 12.5))
                                .foregroundStyle(ToolrollPalette.muted)
                        }
                        .padding(.vertical, 28)
                        .frame(maxWidth: .infinity, alignment: .center)
                    } else if let preview {
                        titleField
                        detailsDisclosure(preview)
                        statusSummary(preview)
                        changedFilesSection(preview)
                    }

                }
                .padding(18)
                .disabled(busy)
            }

            HairlineDivider()
            if let err = store.chatShipError, !err.isEmpty {
                errorBanner(err)
            }
            footer(preview)
        }
        .frame(width: 510, height: 510)
        .interactiveDismissDisabled(busy)
        .background(ToolrollPalette.ground)
        .animation(reduceMotion ? nil : .easeInOut(duration: DesignTokens.motionFast), value: showDetails)
        .onChange(of: store.chatShipPreview, initial: true) { _, newPreview in
            guard let newPreview, let shown = store.chatShip, newPreview.threadId == shown.threadId,
                  seededShip != shown.id else { return }
            seededShip = shown.id
            selectedMode = newPreview.mode
            titleDraft = newPreview.title
            goalDraft = newPreview.goal
        }
        .sheet(item: store.whileCurrent($stepUpPrompt)) { prompt in
            StepUpConfirmationSheet(
                store: store,
                pressed: prompt.pressed,
                title: "Confirm \(primaryButtonLabel.lowercased())",
                message: prompt.message,
                confirmLabel: primaryButtonLabel,
                onTouchID: store.isTouchIDEnabled ? {
                    guard let pw = await store.unlockPasswordWithTouchID(reason: "Confirm merging changes") else {
                        return "Cancelled."
                    }
                    return await executeShip(prompt.subject, password: pw).problem
                } : nil,
                onSubmitPassword: { pw in
                    await executeShip(prompt.subject, password: pw).problem
                }
            )
        }
    }

    private var header: some View {
        Text("Review changes")
            .font(DesignTokens.typeTitle2)
            .accessibilityAddTraits(.isHeader)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(18)
    }

    private var titleField: some View {
        VStack(alignment: .leading, spacing: 5) {
            Text("Title")
                .font(.system(size: 11.5, weight: .semibold))
                .foregroundStyle(ToolrollPalette.muted)
            TextField("Short summary of this change", text: $titleDraft)
                .textFieldStyle(.plain)
                .font(.system(size: 13))
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
        }
    }

    private func changedFilesSection(_ preview: DirectChatShipPreview) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("Changed files (\(preview.changedFiles.count))")
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.muted)
                Spacer()
                Text(preview.branch)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(ToolrollPalette.muted)
            }
            VStack(alignment: .leading, spacing: 4) {
                ForEach(preview.changedFiles, id: \.self) { file in
                    HStack(spacing: 6) {
                        FileTypeIcon(path: file, size: 12)
                        Text(file)
                            .font(.system(size: 11.5, design: .monospaced))
                            .foregroundStyle(ToolrollPalette.ink.opacity(0.9))
                            .fixedSize(horizontal: false, vertical: true)
                            .textSelection(.enabled)
                    }
                }
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        }
    }

    private func statusSummary(_ preview: DirectChatShipPreview) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(preview.mergeSummary)
                .font(DesignTokens.typeBody)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
            if !preview.canAutoMerge, let reason = preview.autoMergeReason {
                Text(reason).font(DesignTokens.typeCallout)
            }
            Text("Base \(preview.baseSha)")
                .font(DesignTokens.typeMono)
                .textSelection(.enabled)
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
    }

    private func detailsDisclosure(_ preview: DirectChatShipPreview) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Button {
                showDetails.toggle()
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: showDetails ? "chevron.down" : "chevron.right")
                        .font(.system(size: 10, weight: .semibold))
                    Text("Details")
                        .font(.system(size: 12, weight: .medium))
                    Spacer()
                    Text(selectedMode == "ship" ? "Verify and merge" : "Save branch locally")
                        .font(.system(size: 11))
                        .foregroundStyle(ToolrollPalette.muted)
                }
                .foregroundStyle(ToolrollPalette.muted)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if showDetails {
                VStack(alignment: .leading, spacing: 12) {
                    VStack(alignment: .leading, spacing: 5) {
                        Text("Destination")
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(ToolrollPalette.muted)
                        Picker("Destination", selection: $selectedMode) {
                            if preview.canAutoMerge {
                                Text("Verify and merge").tag("ship")
                            }
                            Text("Save branch locally").tag("keep-branch")
                        }
                        .pickerStyle(.segmented)
                        .labelsHidden()
                    }

                    VStack(alignment: .leading, spacing: 4) {
                        Text("Description")
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(ToolrollPalette.muted)
                        TextField("Optional notes for the commit or PR", text: $goalDraft, axis: .vertical)
                            .textFieldStyle(.plain)
                            .font(.system(size: 12.5))
                            .lineLimit(2...4)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 7)
                            .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
                    }

                    Button("Refresh preview") { refreshPreview() }
                        .buttonStyle(KitButtonStyle(.ghost, compact: true))
                }
                .padding(12)
                .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            }
        }
    }

    private func errorBanner(_ err: String) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.system(size: 12))
                .foregroundStyle(ToolrollPalette.danger)
            VStack(alignment: .leading, spacing: 6) {
                Text(err)
                    .font(.system(size: 12))
                    .foregroundStyle(ToolrollPalette.danger)
                    .fixedSize(horizontal: false, vertical: true)
                if let tid = store.chatShipThreadId, store.chatGitBindingErrors[tid] != nil {
                    Button("Repair Git workspace") {
                        Task { [sender = store.sender] in
                            await store.repairChatGitBinding(threadId: tid, from: sender)
                            guard store.still(sender) != nil, store.chatShipThreadId == tid else { return }
                            refreshPreview()
                        }
                    }
                    .buttonStyle(KitButtonStyle(.ghost, compact: true))
                }
            }
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(ToolrollPalette.danger.opacity(0.09), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
    }

    private func footer(_ displayed: DirectChatShipPreview?) -> some View {
        HStack(spacing: 10) {
            if displayed == nil && !busy {
                Button("Retry") { refreshPreview() }
            }
            Spacer()

            Button("Cancel") {
                store.isChatShipSheetOpen = false
                dismiss()
            }
            .buttonStyle(KitButtonStyle(.ghost, compact: true))
            .keyboardShortcut(.cancelAction)
            .disabled(busy)

            Button {
                if needsRepreview { refreshPreview() } else if let displayed { submitShipTap(displayed) }
            } label: {
                HStack(spacing: 6) {
                    if store.isExecutingChatShip || isSubmitting {
                        ProgressView().controlSize(.mini)
                    }
                    Text(primaryButtonLabel)
                    Text("⌘⏎")
                        .font(.system(size: 10.5, weight: .medium))
                        .opacity(0.75)
                }
            }
            .buttonStyle(KitButtonStyle(.primary, compact: true))
            .keyboardShortcut(.return, modifiers: [.command])
            .disabled(preview == nil || busy || (!needsRepreview && selectedMode == "ship" && preview?.canAutoMerge != true))
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 12)
        .background(ToolrollPalette.raised)
    }

    private var busy: Bool {
        isSubmitting || store.isLoadingChatShipPreview || store.isExecutingChatShip
    }

    private func refreshPreview() {
        guard !busy, let shown = store.chatShip else { return }
        isSubmitting = true
        let mode = preview == nil ? nil : selectedMode
        Task {
            defer { isSubmitting = false }
            guard store.chatShip?.id == shown.id else { return }
            await store.reloadChatShipPreview(mode: mode, title: titleDraft, goal: goalDraft)
            guard store.chatShip?.id == shown.id, store.chatShipError == nil, let updated = preview,
                  updated.threadId == shown.threadId else { return }
            selectedMode = updated.mode
            titleDraft = updated.title
            goalDraft = updated.goal
        }
    }

    private func submitShipTap(_ displayed: DirectChatShipPreview) {
        guard !busy, let shown = store.chatShip, seededShip == shown.id,
              displayed == preview, displayed.threadId == shown.threadId,
              !displayed.termsDigest.isEmpty, displayed.mode == "keep-branch" || (displayed.mode == "ship" && displayed.canAutoMerge)
        else { return }
        let pressed = Pressed(client: shown.client)
        let target = ApprovedChatShip(shown: shown, preview: displayed)
        isSubmitting = true
        Task {
            defer { isSubmitting = false }
            guard store.isCurrent(pressed), store.chatShip?.id == shown.id else { return }
            if displayed.title != displayed.title.trimmingCharacters(in: .whitespacesAndNewlines)
                || displayed.goal != displayed.goal.trimmingCharacters(in: .whitespacesAndNewlines) {
                await store.reloadChatShipPreview(mode: displayed.mode, title: displayed.title, goal: displayed.goal)
                guard store.chatShip?.id == shown.id, store.chatShipError == nil else { return }
                guard displayed == preview else {
                    if let updated = preview {
                        selectedMode = updated.mode
                        titleDraft = updated.title
                        goalDraft = updated.goal
                    }
                    store.chatShipError = "Changes updated. Review the preview again."
                    return
                }
            }
            var password = ""
            if displayed.mode == "ship" && store.requireApprovalConfirmation {
                if store.isTouchIDEnabled {
                    password = await store.unlockPasswordWithTouchID(reason: "Confirm merging changes") ?? ""
                }
                guard !password.isEmpty else {
                    if store.isCurrent(pressed), seededShip == shown.id, displayed == preview {
                        stepUpPrompt = PasswordRequest(subject: target, message: "Enter your password to merge these changes.", pressed: pressed)
                    }
                    return
                }
            }
            let reply = await executeShip(target, password: password)
            stepUpPrompt = store.passwordRequest(target, after: reply, on: pressed)
        }
    }

    private func executeShip(_ target: ApprovedChatShip, password: String) async -> ApprovalReply {
        guard seededShip == target.shown.id, store.chatShip?.id == target.shown.id,
              store.isChatShipSheetOpen, store.client === target.shown.client else { return .reconnected }
        let terms = target.preview
        guard terms == preview, !needsRepreview, !store.isLoadingChatShipPreview, !store.isExecutingChatShip else {
            let message = "Changes updated. Review the preview again."
            store.chatShipError = message
            return .refused(message)
        }
        let reply = await store.executeChatShip(mode: terms.mode, title: terms.title, goal: terms.goal, password: password)
        if case .done = reply, store.chatShip?.id == target.shown.id { dismiss() }
        return reply
    }
}
