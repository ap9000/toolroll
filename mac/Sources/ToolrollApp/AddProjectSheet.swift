import AppKit
import SwiftUI
import ToolrollCore
import ToolrollSharedUI

public struct AddProjectSheet: View {
    @Bindable var store: WorkbenchStore
    @Environment(\.dismiss) private var dismiss

    enum Step {
        case menu
        case newRepo
        case github
        case cloneUrl
    }

    private enum FocusField {
        case repoName
        case cloneUrl
    }

    @State private var reviewSession: UUID?
    @State private var review: ToolrollClient.PrivateRepoReview?
    @State private var password = ""
    @State private var step: Step = .menu
    @State private var repoName: String = ""
    @State private var cloneUrl: String = ""
    @State private var parentFolder: String = {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Documents", isDirectory: true).path
    }()
    @State private var errorText: String?
    @State private var isWorking: Bool = false
    @State private var workTask: Task<Void, Never>?
    @FocusState private var focusedField: FocusField?

    public init(store: WorkbenchStore) {
        self.store = store
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                if step != .menu {
                    Button {
                        review = nil
                        password = ""
                        step = .menu
                        errorText = nil
                    } label: {
                        Image(systemName: "arrow.left")
                            .font(DesignTokens.typeHeadline)
                            .foregroundStyle(ToolrollPalette.muted)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Back")
                    .disabled(isWorking)
                }
                Text(headerTitle)
                    .font(DesignTokens.typeTitle2)
                    .foregroundStyle(ToolrollPalette.ink)
                    .accessibilityAddTraits(.isHeader)
                Spacer()
                Button {
                    closeSheet()
                } label: {
                    Image(systemName: "xmark")
                        .font(DesignTokens.typeFootnote.weight(.semibold))
                        .foregroundStyle(ToolrollPalette.muted)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Close")
                .keyboardShortcut(.cancelAction)
            }

            HairlineDivider()

            switch step {
            case .menu:
                VStack(spacing: 4) {
                    optionRow(
                        icon: "folder",
                        title: "Local folder",
                        subtitle: "Open an existing Git repository from Finder"
                    ) {
                        store.isAddProjectSheetOpen = false
                        dismiss()
                        store.pickAndAddLocalFolder()
                    }
                    optionRow(
                        icon: "folder.badge.plus",
                        title: "New project",
                        subtitle: "Create and initialize a new Git repository on disk"
                    ) {
                        step = .newRepo
                        focusedField = .repoName
                    }
                    optionRow(
                        icon: "link",
                        title: "Clone Git URL",
                        subtitle: "Clone a GitHub or remote repository locally"
                    ) {
                        step = .cloneUrl
                        focusedField = .cloneUrl
                    }

                    if store.isLocalSession && !store.activeProfile.isDemo {
                        optionRow(icon: "lock", title: "New private GitHub repository", subtitle: "Create and open it on this Mac") {
                            repoName = ""
                            step = .github
                            focusedField = .repoName
                        }
                    }

                    if !store.unconnectedGitRepos.isEmpty {
                        HairlineDivider()
                            .padding(.vertical, 6)

                        HStack {
                            Text("Found on \(store.projectsRead == nil ? "this Mac" : store.isLocalSession ? "this Mac" : "this workspace") (\(store.unconnectedGitRepos.count))")
                                .font(DesignTokens.typeHeadline)
                                .foregroundStyle(ToolrollPalette.muted)
                            Spacer()
                        }
                        .padding(.horizontal, 4)
                        .padding(.bottom, 2)

                        ScrollView {
                            VStack(spacing: 2) {
                                ForEach(store.unconnectedGitRepos.prefix(24)) { repo in
                                    Button {
                                        store.isAddProjectSheetOpen = false
                                        dismiss()
                                        Task { [sender = store.sender] in await store.addLocalProject(path: repo.path, from: sender) }
                                    } label: {
                                        HStack(spacing: 8) {
                                            Image(systemName: "folder")
                                                .font(DesignTokens.typeCallout)
                                                .foregroundStyle(ToolrollPalette.muted)
                                                .frame(width: 16)
                                                .accessibilityHidden(true)
                                            VStack(alignment: .leading, spacing: 1) {
                                                HStack(spacing: 6) {
                                                    Text(repo.name)
                                                        .font(DesignTokens.typeBody.weight(.medium))
                                                        .foregroundStyle(ToolrollPalette.ink)
                                                        .lineLimit(1)
                                                    if let branch = repo.branch {
                                                        Text(branch)
                                                            .font(DesignTokens.typeCaption)
                                                            .foregroundStyle(ToolrollPalette.muted)
                                                            .lineLimit(1)
                                                    }
                                                }
                                                Text(ComposerAttachmentStore.abbreviateHomePath(repo.path))
                                                    .font(DesignTokens.typeCaption)
                                                    .foregroundStyle(ToolrollPalette.secondary(0.8))
                                                    .lineLimit(1)
                                                    .truncationMode(.middle)
                                            }
                                            Spacer()
                                            Text("Add")
                                                .font(DesignTokens.typeFootnote.weight(.medium))
                                                .foregroundStyle(ToolrollPalette.muted)
                                        }
                                        .padding(.horizontal, 8)
                                        .padding(.vertical, 6)
                                        .toolrollHoverSurface(cornerRadius: DesignTokens.radiusSm)
                                    }
                                    .buttonStyle(.plain)
                                    .accessibilityLabel("Add \(repo.name)")
                                }
                            }
                        }
                        .frame(maxHeight: 240)
                    }
                }

            case .newRepo:
                VStack(alignment: .leading, spacing: 10) {
                    field("Project name", text: $repoName, placeholder: "my-new-app", focus: .repoName) {
                        createNewGitProject()
                    }
                    parentFolderRow
                    if let errorText {
                        Text(errorText)
                            .font(DesignTokens.typeCallout)
                            .foregroundStyle(ToolrollPalette.danger)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    HStack(spacing: DesignTokens.spaceSm) {
                        if isWorking {
                            ProgressView("Git will keep running if you close this window.")
                                .controlSize(.small)
                        }
                        Spacer()
                        Button(isWorking ? "Creating…" : "Create and open") {
                            createNewGitProject()
                        }
                        .buttonStyle(KitButtonStyle(.primary))
                        .keyboardShortcut(.defaultAction)
                        .disabled(isWorking || repoName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }

            case .github:
                VStack(alignment: .leading, spacing: 12) {
                    if let review {
                        Text(verbatim: review.nameWithOwner).font(DesignTokens.typeHeadline)
                        Text(verbatim: review.target).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                        Text("Private on GitHub. Added without build permissions.")
                        if review.passwordRequired {
                            SecureField("Toolroll password", text: $password).toolrollField().disabled(isWorking)
                        }
                    } else {
                        field("Repository name", text: $repoName, placeholder: "my-project", focus: .repoName) {
                            if review == nil { github() }
                        }
                    }
                    if let errorText { Text(errorText).fixedSize(horizontal: false, vertical: true) }
                    HStack {
                        if isWorking { ProgressView().controlSize(.small) }
                        Spacer()
                        Button(review == nil ? "Review" : "Create and open") { github() }
                            .buttonStyle(KitButtonStyle(.primary))
                            .disabled(isWorking || repoName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
                                      (review?.passwordRequired == true && password.isEmpty))
                    }
                }
            case .cloneUrl:
                VStack(alignment: .leading, spacing: 10) {
                    field("Repository URL or owner/repo", text: $cloneUrl, placeholder: "https://github.com/org/repo.git", focus: .cloneUrl) {
                        cloneGitRepository()
                    }
                    parentFolderRow
                    if let errorText {
                        Text(errorText)
                            .font(DesignTokens.typeCallout)
                            .foregroundStyle(ToolrollPalette.danger)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    HStack(spacing: DesignTokens.spaceSm) {
                        if isWorking {
                            ProgressView("Git will keep running if you close this window.")
                                .controlSize(.small)
                        }
                        Spacer()
                        Button(isWorking ? "Cloning…" : "Clone and open") {
                            cloneGitRepository()
                        }
                        .buttonStyle(KitButtonStyle(.primary))
                        .keyboardShortcut(.defaultAction)
                        .disabled(isWorking || cloneUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }
            }
        }
        .padding(18)
        .frame(width: 440)
        .workspaceBackground()
        .onAppear {
            store.refreshLocalDiscovery()
        }
        .onChange(of: store.pageSessionID) { _, _ in
            guard step == .github else { return }
            review = nil
            reviewSession = nil
            password = ""
            closeSheet()
        }
        .onDisappear {
            workTask?.cancel()
            workTask = nil
        }
    }

    private func closeSheet() {
        workTask?.cancel()
        workTask = nil
        isWorking = false
        store.cancelPendingLeadProjectResume()
        store.isAddProjectSheetOpen = false
        dismiss()
    }

    private var headerTitle: String {
        switch step {
        case .menu: return "Add project"
        case .newRepo: return "New Git project"
        case .github: return "New private GitHub repository"
        case .cloneUrl: return "Clone repository"
        }
    }

    private func optionRow(icon: String, title: String, subtitle: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 12) {
                Image(systemName: icon)
                    .font(DesignTokens.typeBody)
                    .foregroundStyle(ToolrollPalette.ink)
                    .frame(width: 22)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(DesignTokens.typeHeadline)
                        .foregroundStyle(ToolrollPalette.ink)
                    Text(subtitle)
                        .font(DesignTokens.typeCallout)
                        .foregroundStyle(ToolrollPalette.muted)
                }
                Spacer()
                Image(systemName: "chevron.right")
                    .font(DesignTokens.typeCaption.weight(.semibold))
                    .foregroundStyle(ToolrollPalette.muted)
                    .accessibilityHidden(true)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func field(_ label: String, text: Binding<String>, placeholder: String, focus: FocusField, onSubmit: @escaping () -> Void) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(label)
                .font(DesignTokens.typeFootnote.weight(.medium))
                .foregroundStyle(ToolrollPalette.muted)
            TextField(placeholder, text: text)
                .focused($focusedField, equals: focus)
                .accessibilityLabel(label)
                .toolrollField()
                .font(DesignTokens.typeMono)
                .disabled(isWorking)
                .onSubmit(onSubmit)
        }
    }

    private var parentFolderRow: some View {
        HStack {
            VStack(alignment: .leading, spacing: 2) {
                Text("Location")
                    .font(DesignTokens.typeFootnote.weight(.medium))
                    .foregroundStyle(ToolrollPalette.muted)
                Text(ComposerAttachmentStore.abbreviateHomePath(parentFolder))
                    .font(DesignTokens.typeMono)
                    .foregroundStyle(ToolrollPalette.ink)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .help(parentFolder)
            }
            Spacer()
            Button("Choose…") {
                let panel = NSOpenPanel()
                panel.canChooseDirectories = true
                panel.canChooseFiles = false
                if panel.runModal() == .OK, let url = panel.url {
                    parentFolder = url.path
                }
            }
            .buttonStyle(KitButtonStyle(.ghost, compact: true))
            .disabled(isWorking)
        }
    }

    private func createNewGitProject() {
        let name = repoName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !isWorking, !name.isEmpty else { return }
        prepareRepository(name: name)
    }

    private func github() {
        guard !isWorking, let client = store.client else { return }
        let session = store.pageSessionID
        isWorking = true
        errorText = nil
        workTask = Task { [sender = store.sender, review, password, repoName] in
            defer { isWorking = false }
            do {
                guard !Task.isCancelled, store.still(sender) != nil, store.client === client,
                      store.pageSessionID == session, review == nil || reviewSession == session else { return }
                if let review {
                    self.password = ""
                    try await client.createPrivateRepository(review, password: password)
                    guard !Task.isCancelled, store.still(sender) != nil, store.client === client, store.pageSessionID == session else { return }
                    workTask = nil
                    dismiss()
                    await store.finishLocalProjectAdd(folderName: (review.target as NSString).lastPathComponent,
                        folderPath: review.target, reply: "Created " + review.nameWithOwner, from: sender)
                } else {
                    let result = try await client.reviewPrivateRepository(name: repoName)
                    guard !Task.isCancelled, store.still(sender) != nil, store.client === client, store.pageSessionID == session else { return }
                    self.reviewSession = session
                    self.review = result
                }
            } catch {
                guard !Task.isCancelled, store.still(sender) != nil, store.client === client, store.pageSessionID == session else { return }
                self.review = nil
                errorText = (review.map { "Check GitHub for " + $0.nameWithOwner + " before retrying. " } ?? "") + error.localizedDescription
            }
        }
    }

    private func cloneGitRepository() {
        guard !isWorking else { return }
        var raw = cloneUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        if !raw.contains("://") && !raw.hasPrefix("git@") && raw.contains("/") {
            raw = "https://github.com/\(raw).git"
        }
        guard HardenedGit.isCloneURL(raw) else {
            errorText = "Enter an https or ssh address, like https://github.com/owner/repo."
            return
        }
        let repoSlug = URL(string: raw)?.deletingPathExtension().lastPathComponent ?? "cloned-repo"
        prepareRepository(name: repoSlug, clone: raw)
    }

    private func prepareRepository(name: String, clone: String? = nil) {
        guard !name.isEmpty, name != ".", name != "..", !name.contains("/") else {
            errorText = "Enter a single folder name."
            return
        }
        let folder = parentFolder
        let target = URL(fileURLWithPath: folder).appendingPathComponent(name, isDirectory: true)
        isWorking = true
        errorText = nil
        workTask = Task { [sender = store.sender] in
            defer { isWorking = false }
            guard !Task.isCancelled, store.still(sender) != nil else { return }
            do {
                if let clone {
                    try await runGit(["clone", "--no-recurse-submodules", "--", clone, target.path], in: folder, timeout: 600, forwardSSHAgent: true)
                } else {
                    try FileManager.default.createDirectory(at: target, withIntermediateDirectories: true)
                    try await runGit(["init", "-b", "main"], in: target.path)
                }
                guard !Task.isCancelled, store.still(sender) != nil else { return }
                workTask = nil
                dismiss()
                await store.addLocalProject(path: target.path, from: sender)
            } catch {
                if !Task.isCancelled { errorText = error.localizedDescription }
            }
        }
    }

    private func runGit(_ args: [String], in cwd: String, timeout: TimeInterval = 30, forwardSSHAgent: Bool = false) async throws {
        let out = await Task.detached(priority: .userInitiated) {
            HardenedGit.run(args, in: cwd, timeout: timeout, forwardSSHAgent: forwardSSHAgent)
        }.value
        guard let out else { throw ToolrollClientError.refused("git didn't finish. Nothing was added.") }
        if out.status != 0 {
            throw ToolrollClientError.refused(out.stderr.isEmpty ? "git failed." : out.stderr)
        }
    }
}
