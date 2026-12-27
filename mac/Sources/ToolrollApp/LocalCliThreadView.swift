import AppKit
import SwiftUI
import ToolrollCore
import ToolrollSharedUI

public struct LocalCliThreadView: View {
    @Bindable var store: WorkbenchStore
    let thread: LocalCliThread
    var isFocused: Bool = true
    var embeddedInCard: Bool = false
    @State private var messages: [LocalCliMessage]?
    @State private var copiedResume: Bool = false

    public init(store: WorkbenchStore, thread: LocalCliThread, isFocused: Bool = true, embeddedInCard: Bool = false) {
        self.store = store
        self.thread = thread
        self.isFocused = isFocused
        self.embeddedInCard = embeddedInCard
    }

    private var isRepoConnected: Bool {
        store.allProjects.contains { $0.caseInsensitiveCompare(thread.projectName) == .orderedSame }
    }

    private var providerSymbol: String {
        switch thread.provider.rawValue.lowercased() {
        case let p where p.contains("claude"): "sparkles"
        case let p where p.contains("codex"), let p where p.contains("openai"): "cpu"
        case let p where p.contains("gemini"): "wand.and.stars"
        default: "terminal"
        }
    }

    private var folderLabel: String {
        if let branch = thread.branch, !branch.isEmpty {
            return "\(thread.projectName) · \(branch)"
        }
        return thread.projectPath.map { ComposerAttachmentStore.abbreviateHomePath($0) } ?? thread.projectName
    }

    public var body: some View {
        if embeddedInCard {
            threadBody
        } else {
            ThreadPaneCard(
                symbol: providerSymbol,
                name: thread.provider.displayName,
                folder: folderLabel,
                isFocused: isFocused,
                isZoomed: store.paneWorkspace.zoomedPaneId != nil,
                canClose: store.paneWorkspace.isSplit,
                onSplitRight: { store.splitPaneRight() },
                onSplitDown: { store.splitPaneDown() },
                onToggleZoom: store.paneWorkspace.isSplit ? { store.toggleZoomPane() } : nil,
                onClose: { store.closeFocusedPane() }
            ) {
                threadBody
            }
            .padding(PaneSplitCanvasView<EmptyView>.paneGap)
            .background(ToolrollPalette.ground)
        }
    }

    private var threadBody: some View {
        VStack(spacing: 0) {
            ScrollView(.horizontal) { actionBar }
                .task(id: thread.id) {
                    messages = nil
                    copiedResume = false
                    guard store.isLocalSession && !store.activeProfile.isDemo else { return }
                    let history = thread
                    let loaded = await Task.detached(priority: .utility) {
                        LocalWorkspaceDiscovery.loadCliThreadMessages(thread: history, limit: 80)
                    }.value
                    if !Task.isCancelled { messages = loaded }
                }
            HairlineDivider()

            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(thread.title)
                            .font(.system(size: 15, weight: .semibold))
                            .foregroundStyle(ToolrollPalette.ink)
                            .textSelection(.enabled)
                        HStack(spacing: 8) {
                            Text("Session \(thread.sessionId.prefix(12))")
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundStyle(ToolrollPalette.muted)
                            Text("·")
                                .foregroundStyle(DesignTokens.textTertiary)
                            Text("Updated \(thread.relativeAge) ago")
                                .font(.system(size: 11))
                                .foregroundStyle(ToolrollPalette.muted)
                            if let path = thread.projectPath {
                                Text("·")
                                    .foregroundStyle(DesignTokens.textTertiary)
                                Text(ComposerAttachmentStore.abbreviateHomePath(path))
                                    .font(.system(size: 11, design: .monospaced))
                                    .foregroundStyle(ToolrollPalette.muted)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                            }
                        }
                    }
                    .padding(.bottom, 4)

                    if messages == nil {
                        ProgressView()
                    } else if messages?.isEmpty == true {
                        VStack(alignment: .leading, spacing: 6) {
                            Text("No text messages parsed from this session file.")
                                .font(.system(size: 12.5, weight: .medium))
                                .foregroundStyle(ToolrollPalette.muted)
                        }
                        .padding(14)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
                    } else {
                        LazyVStack(alignment: .leading, spacing: 10) {
                            ForEach(messages ?? []) { msg in
                                let isUser = msg.role == "user"
                                VStack(alignment: .leading, spacing: 5) {
                                    Text(isUser ? "You" : thread.provider.displayName)
                                        .font(.system(size: 11, weight: .semibold))
                                        .foregroundStyle(isUser ? ToolrollPalette.ink : ToolrollPalette.muted)
                                    Text(msg.text)
                                        .font(.system(size: 13))
                                        .foregroundStyle(ToolrollPalette.ink)
                                        .textSelection(.enabled)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                                .padding(12)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(
                                    isUser ? ToolrollPalette.raised : ToolrollPalette.codeBg,
                                    in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous)
                                )
                            }
                        }
                    }
                }
                .padding(18)
            }
        }
        .background(ToolrollPalette.paper)
    }

    static func copyableResumeCommand(for thread: LocalCliThread) -> String? {
        let id = thread.sessionId
        guard !id.isEmpty, !id.hasPrefix("-"),
              id.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || "._-".contains($0)) }) else { return nil }
        guard let path = thread.projectPath else { return thread.resumeCommand }
        guard path.rangeOfCharacter(from: .controlCharacters) == nil else { return nil }
        let quotedPath = path.replacingOccurrences(of: "'", with: "'\\''")
        return "cd -- '\(quotedPath)' && \(thread.resumeCommand)"
    }

    private var actionBar: some View {
        HStack(spacing: 8) {
            if !isRepoConnected, let path = thread.projectPath {
                Button("Connect Repo") {
                    Task { [sender = store.sender] in await store.addLocalProject(path: path, from: sender) }
                }
                .buttonStyle(KitButtonStyle(.ghost, compact: true))
                .help("Add \(thread.projectName) to Toolroll")
            }

            Spacer(minLength: 8)

            Button("Open in Terminal", systemImage: "terminal") {
                store.openNewTerminal(project: thread.projectPath ?? thread.projectName)
            }
            .buttonStyle(.borderless)
            .disabled(!store.supportsProjectTerminals)
            .help("Open a shell without running the resume command")

            Button {
                guard let cmd = Self.copyableResumeCommand(for: thread) else {
                    store.notice = WorkbenchNotice(kind: .refusal, message: "This session has an invalid ID or folder. Open the transcript in Finder to check it.")
                    return
                }
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(cmd, forType: .string)
                copiedResume = true
                Task {
                    try? await Task.sleep(for: .seconds(1.5))
                    copiedResume = false
                }
            } label: {
                Label(copiedResume ? "Copied" : "Copy Resume", systemImage: copiedResume ? "checkmark" : "terminal")
            }
            .buttonStyle(KitButtonStyle(.ghost, compact: true))
            .help("Copy `\(thread.resumeCommand)` to resume in your terminal")

            Button {
                Task { [sender = store.sender] in await store.continueCliThreadAsTask(thread, from: sender) }
            } label: {
                Label("Continue in Toolroll", systemImage: "arrow.right")
            }
            .buttonStyle(KitButtonStyle(.primary, compact: true))
            .help("Open Launchpad in \(thread.projectName) with this thread as context")

            Button {
                NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: thread.filePath)])
            } label: {
                Image(systemName: "folder")
                    .font(.system(size: 11))
                    .foregroundStyle(ToolrollPalette.muted)
                    .frame(width: 24, height: 24)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Reveal in Finder")
            .help("Reveal raw session file in Finder")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .background(ToolrollPalette.paper)
    }
}
